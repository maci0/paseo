// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { HostProjectListItem } from "@/projects/host-projects";
import { useNewWorkspaceProjectPicker } from "./project-picker";

function project(input: {
  viewKey: string;
  projectKey: string | null;
  projectId: string;
  projectName: string;
}): HostProjectListItem {
  return {
    ...input,
    projectKind: "git",
    iconWorkingDir: `/work/${input.projectId}`,
    hosts: [
      {
        serverId: "host",
        projectId: input.projectId,
        iconWorkingDir: `/work/${input.projectId}`,
        worktreeSupport: "supported",
      },
    ],
    workspaceKeys: [],
  };
}

describe("useNewWorkspaceProjectPicker", () => {
  it("preserves a manual choice when the routed project hydrates", () => {
    const routePlacement = project({
      viewKey: '["host","route-local"]',
      projectKey: null,
      projectId: "route-local",
      projectName: "Route project",
    });
    const hydratedRouteProject = project({
      viewKey: "remote:github.com/acme/route",
      projectKey: "remote:github.com/acme/route",
      projectId: "route-local",
      projectName: "Route project",
    });
    const manualProject = project({
      viewKey: "remote:github.com/acme/manual",
      projectKey: "remote:github.com/acme/manual",
      projectId: "manual-local",
      projectName: "Manual project",
    });
    const { result, rerender } = renderHook(
      ({ routeProject, projects, pickerOpen }) =>
        useNewWorkspaceProjectPicker({
          selectedServerId: "host",
          projects,
          routeProject,
          routeProjectContextViewKey: routePlacement.viewKey,
          lastActiveProject: null,
          allowAllProjects: true,
          pickerOpen,
        }),
      {
        initialProps: {
          routeProject: routePlacement,
          projects: [routePlacement, manualProject],
          pickerOpen: false,
        },
      },
    );

    expect(result.current.selectedProject).toEqual(routePlacement);
    expect(result.current.projectPickerOptions).toHaveLength(0);
    expect(result.current.projectByOptionId.size).toBe(0);

    const projects = [routePlacement, manualProject];
    rerender({ routeProject: routePlacement, projects, pickerOpen: true });
    const initialOptions = result.current.projectPickerOptions;
    rerender({ routeProject: routePlacement, projects, pickerOpen: false });
    expect(result.current.projectPickerOptions).toHaveLength(0);
    rerender({ routeProject: routePlacement, projects, pickerOpen: true });
    expect(result.current.projectPickerOptions).toBe(initialOptions);

    const manualOption = result.current.projectPickerOptions.find(
      (option) => option.label === manualProject.projectName,
    );
    expect(manualOption).toBeDefined();
    act(() => result.current.handleSelectProjectOption(manualOption!.id));
    expect(result.current.selectedProject).toEqual(manualProject);

    rerender({
      routeProject: hydratedRouteProject,
      projects: [hydratedRouteProject, manualProject],
      pickerOpen: false,
    });

    expect(result.current.selectedProject).toEqual(manualProject);
  });
});

it.skipIf(process.env.PASEO_BENCH_PROJECT_PICKER !== "1")(
  "profiles the closed picker with 100,000 projects",
  () => {
    const projects = Array.from({ length: 100_000 }, (_, index) =>
      project({
        viewKey: `view-${index}`,
        projectKey: `key-${index}`,
        projectId: `project-${index}`,
        projectName: `Project ${index}`,
      }),
    );
    const timings: number[] = [];
    for (let iteration = 0; iteration < 11; iteration++) {
      const started = performance.now();
      const { result, unmount } = renderHook(() =>
        useNewWorkspaceProjectPicker({
          selectedServerId: "host",
          projects,
          routeProject: projects[0]!,
          routeProjectContextViewKey: projects[0]!.viewKey,
          lastActiveProject: null,
          allowAllProjects: true,
          pickerOpen: false,
        }),
      );
      const elapsed = performance.now() - started;
      expect(result.current.selectedProject).toBe(projects[0]);
      expect(result.current.projectPickerOptions).toHaveLength(0);
      unmount();
      if (iteration >= 2) timings.push(elapsed);
    }
    timings.sort((left, right) => left - right);
    process.stdout.write(
      `${JSON.stringify({ projects: projects.length, medianMs: timings[4] })}\n`,
    );
  },
);
