import * as Effect from "effect/Effect";

import * as DesktopIpc from "../ipc/DesktopIpc.ts";
// fork-addons:begin
import * as HostReleaseIpc from "../updates/HostReleaseIpc.ts"; // Fork add-on(host-releases)
import * as LocalSourceIpc from "../updates/LocalSourceIpc.ts"; // Fork add-on(upstream-sync)
import * as UpdateGateIpc from "../updates/UpdateGateIpc.ts"; // Fork add-on(maintenance-queue)
// fork-addons:end
import { confirm } from "./confirm.ts";

/** Registers every fork add-on IPC method next to the upstream handlers. */
export const installForkIpcHandlers = Effect.fn("desktop.ipc.installForkHandlers")(function* (
  ipc: DesktopIpc.DesktopIpc["Service"],
) {
  const handleAll = <E, R>(methods: ReadonlyArray<DesktopIpc.DesktopIpcMethod<E, R>>) =>
    Effect.forEach(methods, (method) => ipc.handle(method), { discard: true });
  yield* handleAll([confirm]);
  // fork-addons:begin
  yield* handleAll(yield* LocalSourceIpc.makeMethods); // Fork add-on(upstream-sync)
  yield* handleAll(UpdateGateIpc.methods); // Fork add-on(maintenance-queue)
  yield* handleAll(HostReleaseIpc.methods); // Fork add-on(host-releases)
  // fork-addons:end
});
