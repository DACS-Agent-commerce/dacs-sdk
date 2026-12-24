// Test-only stand-in for one `npm install` of local archives, run by a PATH shim in place of npm: materializes the
// archives named in the arguments into the current directory. With `--driver-from <directory>`, the native driver is the
// real one from the completed install in that directory.
import { materializeInstall } from "./release-source-tree.mjs";

const args = process.argv.slice(2);
const at = args.indexOf("--driver-from");
materializeInstall(process.cwd(), args.filter((arg) => arg.endsWith(".tgz")), { driverFrom: at < 0 ? undefined : args[at + 1] });
