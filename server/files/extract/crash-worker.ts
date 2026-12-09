/** A worker that throws while handling a job, used by the tests to check that the runner recovers. */
declare const self: Worker;
self.onmessage = () => {
  throw new Error("worker crashed");
};

export {};
