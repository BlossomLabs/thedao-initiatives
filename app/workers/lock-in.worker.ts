import { type LockInReply, type LockInRequest, runLockIn } from "../lib/lock-in-work";

const scope = self as unknown as {
  postMessage: (e: LockInReply) => void;
  onmessage: ((ev: MessageEvent<LockInRequest>) => void) | null;
};
let current: AbortController | undefined;
scope.onmessage = (ev) => {
  current?.abort();
  const ctl = new AbortController();
  current = ctl;
  const { key, c, inputs } = ev.data;
  runLockIn(inputs, c, ctl.signal).then(
    (value) => {
      if (!ctl.signal.aborted) scope.postMessage({ key, c, value });
    },
    () => {
      if (!ctl.signal.aborted) scope.postMessage({ key, c });
    },
  );
};
