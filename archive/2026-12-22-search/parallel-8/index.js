import { ForgeRuntime } from "./forge/runtime.js";
import main from "./extension-main.js";
export default async function (pi) {
    if (!ForgeRuntime.enabled())
        return;
    await main(pi);
}
