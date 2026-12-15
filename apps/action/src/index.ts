import { runAction } from "./main";

process.exitCode = await runAction({ env: process.env });
