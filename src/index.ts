import { createProgram } from "./cli.js";

const program = createProgram();
program.parseAsync().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
