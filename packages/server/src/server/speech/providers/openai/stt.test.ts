import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

const { openAiConstructorOptionsMock, transcriptionsCreateMock } = vi.hoisted(() => ({
  openAiConstructorOptionsMock: vi.fn(),
  transcriptionsCreateMock: vi.fn(),
}));

vi.mock("openai", () => ({
  OpenAI: vi.fn(function OpenAI(options: unknown) {
    openAiConstructorOptionsMock(options);
    return {
      audio: {
        transcriptions: {
          create: transcriptionsCreateMock,
        },
      },
    };
  }),
}));

import { OpenAISTT } from "./stt.js";

describe("OpenAISTT", () => {
  afterEach(() => {
    openAiConstructorOptionsMock.mockReset();
    transcriptionsCreateMock.mockReset();
  });

  test("passes configured baseUrl to the OpenAI client", () => {
    const provider = new OpenAISTT(
      { apiKey: "sk-test", baseUrl: "https://speech.example.com/v1" },
      pino({ level: "silent" }),
    );

    expect(provider.id).toBe("openai");
    expect(openAiConstructorOptionsMock).toHaveBeenCalledWith({
      apiKey: "sk-test",
      baseURL: "https://speech.example.com/v1",
    });
  });

  test.each([
    { language: "pt", prompt: "Only transcribe the speaker." },
    { language: undefined, prompt: "" },
  ])("sends only configured transcription hints: %o", async ({ language, prompt }) => {
    transcriptionsCreateMock.mockImplementation(
      async (request: { file: NodeJS.ReadableStream }) => {
        await new Promise<void>((resolve, reject) => {
          request.file.once("error", reject);
          request.file.once("end", resolve);
          request.file.resume();
        });
        return { text: "hello" };
      },
    );

    const provider = new OpenAISTT(
      { apiKey: "sk-test", model: "gpt-4o-transcribe" },
      pino({ level: "silent" }),
    );
    const session = provider.createSession({
      logger: pino({ level: "silent" }),
      language,
      prompt,
    });

    const transcript = new Promise<string>((resolve, reject) => {
      session.on("transcript", (event) => {
        if (event.isFinal) {
          resolve(event.transcript);
        }
      });
      session.on("error", (error) => {
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });

    await session.connect();
    session.appendPcm16(Buffer.from([0, 0, 0, 0]));
    session.commit();

    await expect(transcript).resolves.toBe("hello");
    expect(transcriptionsCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-4o-transcribe",
        response_format: "json",
      }),
    );
    const request = transcriptionsCreateMock.mock.calls[0][0];
    if (language) {
      expect(request.language).toBe(language);
      expect(request.prompt).toBe(prompt);
    } else {
      expect(request).not.toHaveProperty("language");
      expect(request).not.toHaveProperty("prompt");
    }
  });

  test("ignores non-finite logprobs instead of averaging them into a confident transcript", async () => {
    // typeof NaN is "number", so a guard on type alone let NaN reach the
    // average; NaN < threshold is false, so the transcript passed as confident
    // and avgLogprob serialized to null downstream.
    transcriptionsCreateMock.mockImplementation(async () => ({
      text: "garbled",
      logprobs: [
        { token: "ga", logprob: Number.NaN },
        { token: "rbled", logprob: -12 },
      ],
    }));

    const provider = new OpenAISTT(
      { apiKey: "sk-test", model: "gpt-4o-transcribe" },
      pino({ level: "silent" }),
    );
    const session = provider.createSession({ logger: pino({ level: "silent" }) });

    const finalEvent = new Promise<{ avgLogprob?: number; isLowConfidence?: boolean }>(
      (resolve, reject) => {
        session.on("transcript", (event) => {
          if (event.isFinal) resolve(event);
        });
        session.on("error", (error) => {
          reject(error instanceof Error ? error : new Error(String(error)));
        });
      },
    );

    await session.connect();
    session.appendPcm16(Buffer.from([0, 0, 0, 0]));
    session.commit();

    const event = await finalEvent;
    expect(event.avgLogprob).toBeUndefined();
    expect(event.isLowConfidence).toBe(false);
  });
});
