import { after, test } from "node:test";

// Append publication after all registered file hooks. A failing hook stops the chain.
export function nodeTests(publication) {
  let registered = 0;
  let completed = 0;
  after(file => file.after(() => {
    if (!registered || completed !== registered) return;
    const write = publication();
    process.once("exit", code => {
      if (code === 0) write();
    });
  }));
  return (name, options, check) => {
    registered++;
    if (typeof options === "function") {
      check = options;
      options = {};
    }
    return test(name, options, async t => {
      let required = true;
      for (const method of ["skip", "todo"]) {
        const original = t[method].bind(t);
        t[method] = reason => {
          required = false;
          original(reason);
        };
      }
      await check(t);
      if (required && !options.todo && !t.signal.aborted) completed++;
    });
  };
}
