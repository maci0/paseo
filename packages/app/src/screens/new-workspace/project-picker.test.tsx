// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { HostProjectListItem } from "@/projects/host-projects";
import { NO_PROJECT_OPTION_ID, useNewWorkspaceProjectPicker } from "./project-picker";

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

const NO_PROJECT_UNSUPPORTED = {
  supported: false,
  requested: false,
  projectsLoaded: true,
  label: "No project",
};

function hostProject(
  serverId: string,
  projectId: string,
  projectName: string,
): HostProjectListItem {
  return {
    viewKey: `["${serverId}","${projectId}"]`,
    projectKey: null,
    projectName,
    projectKind: "git",
    iconWorkingDir: `/work/${projectId}`,
    hosts: [
      {
        serverId,
        projectId,
        iconWorkingDir: `/work/${projectId}`,
        worktreeSupport: "supported",
      },
    ],
    workspaceKeys: [],
  };
}

interface PickerProps {
  serverId: string;
  projects: HostProjectListItem[];
  supported: boolean;
  requested?: boolean;
  projectsLoaded?: boolean;
  lastActiveProject?: HostProjectListItem | null;
}

function renderPicker(initialProps: PickerProps) {
  return renderHook(
    (props: PickerProps) =>
      useNewWorkspaceProjectPicker({
        selectedServerId: props.serverId,
        projects: props.projects,
        routeProject: null,
        routeProjectContextViewKey: null,
        lastActiveProject: props.lastActiveProject ?? null,
        allowAllProjects: true,
        noProject: {
          supported: props.supported,
          requested: props.requested ?? false,
          projectsLoaded: props.projectsLoaded ?? true,
          label: "No project",
        },
      }),
    { initialProps },
  );
}

describe("No project in New workspace", () => {
  const api = hostProject("new-host", "api", "API");
  const web = hostProject("new-host", "web", "Web");
  const legacy = hostProject("old-host", "legacy", "Legacy");

  it("starts with no project on a host that has no projects", () => {
    const { result } = renderPicker({ serverId: "new-host", projects: [], supported: true });

    expect(result.current.choice).toEqual({ kind: "no-project" });
    expect(result.current.selectedProject).toBeNull();
    expect(result.current.selectedSourceDirectory).toBeNull();
    expect(result.current.selectedProjectOptionId).toBe(NO_PROJECT_OPTION_ID);
    expect(result.current.projectPickerOptions).toEqual([
      { id: NO_PROJECT_OPTION_ID, label: "No project", pinned: true },
    ]);
  });

  it("waits for the host's projects before starting with no project", () => {
    const { result, rerender } = renderPicker({
      serverId: "new-host",
      projects: [],
      supported: true,
      projectsLoaded: false,
    });
    expect(result.current.choice).toEqual({ kind: "unset" });

    rerender({ serverId: "new-host", projects: [api], supported: true, projectsLoaded: true });
    expect(result.current.choice).toEqual({ kind: "project", project: api });
  });

  it("keeps the existing project default and pins No project above the projects", () => {
    const { result } = renderPicker({
      serverId: "new-host",
      projects: [api, web],
      supported: true,
      lastActiveProject: web,
    });

    expect(result.current.choice).toEqual({ kind: "project", project: web });
    expect(result.current.projectPickerOptions.map((option) => option.id)).toEqual([
      NO_PROJECT_OPTION_ID,
      `project:${api.viewKey}`,
      `project:${web.viewKey}`,
    ]);

    act(() => result.current.handleSelectProjectOption(NO_PROJECT_OPTION_ID));
    expect(result.current.choice).toEqual({ kind: "no-project" });
    expect(result.current.selectedProject).toBeNull();
    expect(result.current.selectedSourceDirectory).toBeNull();

    act(() => result.current.handleSelectProjectOption(`project:${api.viewKey}`));
    expect(result.current.choice).toEqual({ kind: "project", project: api });
  });

  it("starts with no project when the route asks for it, even with projects", () => {
    const { result } = renderPicker({
      serverId: "new-host",
      projects: [api],
      supported: true,
      requested: true,
    });

    expect(result.current.choice).toEqual({ kind: "no-project" });
  });

  it("offers no project only on a host that supports it", () => {
    const { result } = renderPicker({
      serverId: "old-host",
      projects: [legacy],
      supported: false,
      requested: true,
    });

    expect(result.current.choice).toEqual({ kind: "project", project: legacy });
    expect(result.current.projectPickerOptions.map((option) => option.id)).toEqual([
      `project:${legacy.viewKey}`,
    ]);
    act(() => result.current.handleSelectProjectOption(NO_PROJECT_OPTION_ID));
    expect(result.current.choice).toEqual({ kind: "project", project: legacy });
  });

  it("leaves no project for the other host's default project when that host cannot use it", () => {
    const projects = [api, legacy];
    const { result, rerender } = renderPicker({ serverId: "new-host", projects, supported: true });
    act(() => result.current.handleSelectProjectOption(`project:${api.viewKey}`));
    act(() => result.current.handleSelectProjectOption(NO_PROJECT_OPTION_ID));
    expect(result.current.choice).toEqual({ kind: "no-project" });

    rerender({ serverId: "old-host", projects, supported: false });
    expect(result.current.choice).toEqual({ kind: "project", project: legacy });
    expect(result.current.selectedSourceDirectory).toBe("/work/legacy");

    rerender({ serverId: "new-host", projects, supported: true });
    expect(result.current.choice).toEqual({ kind: "no-project" });
  });

  it("starts with no project after switching to a host that has no projects", () => {
    const { result, rerender } = renderPicker({
      serverId: "old-host",
      projects: [legacy],
      supported: false,
    });
    expect(result.current.choice).toEqual({ kind: "project", project: legacy });

    rerender({ serverId: "new-host", projects: [legacy], supported: true });
    expect(result.current.choice).toEqual({ kind: "no-project" });
  });
});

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
          noProject: NO_PROJECT_UNSUPPORTED,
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
          noProject: NO_PROJECT_UNSUPPORTED,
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
