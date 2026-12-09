/** A deliberately stuck extraction worker, used by the tests to check that the runner kills hung jobs. */
declare const self: Worker;
self.onmessage = () => {
  for (;;) {
    /* never returns */
  }
};

export {};
