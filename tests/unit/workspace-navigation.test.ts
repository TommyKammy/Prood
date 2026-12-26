import { afterEach, describe, expect, it, vi } from "vitest";
import { handleWorkspacePop, type RouteContext } from "../../apps/web/src/workspace/route-controller.js";
import { WorkspaceNavigation } from "../../apps/web/src/workspace/navigation.js";

afterEach(() => vi.unstubAllGlobals());

describe("workspace history while a draft decision is pending", () => {
  function setup(index: number) {
    const history = { state: { proodIndex: index }, go: vi.fn() };
    vi.stubGlobal("window", { history });
    const navigation = new WorkspaceNavigation();
    const root = {} as HTMLElement;
    let resolve!: (allowed: boolean) => void;
    const decision = new Promise<boolean>(done => { resolve = done; });
    const confirm = vi.fn(() => decision);
    const apply = vi.fn();
    navigation.pop(root, confirm, apply);
    return { navigation, history, confirm, apply, resolve, root };
  }

  it.each([true, false])("returns to the draft before replaying a forward step (allowed=%s)", async allowed => {
    const { navigation, history, confirm, apply, resolve, root } = setup(1);
    expect(history.go).toHaveBeenCalledWith(-1);
    history.state.proodIndex = 0;
    navigation.pop(root, confirm, apply);
    resolve(allowed);
    await Promise.resolve();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(history.go.mock.calls).toEqual(allowed ? [[-1], [1]] : [[-1]]);
    expect(apply).not.toHaveBeenCalled();
  });

  it.each([0, 1])("ignores a late decision after reset (delta=%s)", async delta => {
    const { navigation, history, confirm, apply, resolve, root } = setup(delta);
    if (delta) {
      history.state.proodIndex = 0;
      navigation.pop(root, confirm, apply);
    }
    navigation.reset();
    history.go.mockClear();
    resolve(true);
    await Promise.resolve();
    expect(history.go).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });
});

it("does not dispose a replacement pane while My tasks confirms leaving", async () => {
  vi.stubGlobal("window", { history: { state: {} }, location: { pathname: "/", search: "" } });
  let resolve!: (allowed: boolean) => void;
  const pending = new Promise<boolean>(done => { resolve = done; });
  const confirmMyTaskLeave = vi.fn(() => pending);
  const paneHost = {
    taskPane: { confirmLeave: vi.fn().mockResolvedValue(true) },
    dispose: vi.fn(),
  };
  const apply = vi.fn();
  handleWorkspacePop({
    host: { ensureMountNodes: () => ({}) },
    navigation: new WorkspaceNavigation(),
    paneHost,
    leavePortfolio: () => true,
    workbenchHost: { confirmMyTaskLeave },
  } as unknown as RouteContext, apply);
  await Promise.resolve();
  expect(confirmMyTaskLeave).toHaveBeenCalledOnce();
  paneHost.taskPane = { confirmLeave: vi.fn() };
  resolve(true);
  await new Promise(done => setTimeout(done, 0));
  expect(paneHost.dispose).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
});
