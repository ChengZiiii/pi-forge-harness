import { conditional, fragment, instance, ref, stage, workflow } from "../../src/forge/workflows/dynamic/typed-authoring.js";

const ready = ref<boolean>("input.ready");
const count = ref<number>("input.count");
const step = stage<boolean>("scan", "solo", "scanner", { ready, count });
const branch = conditional("choose", ready, [step], [step]);
const reusable = fragment([branch]);
workflow({ steps: 8, parallel: 1, attempts: 1, seconds: 30 }, instance("first", reusable), []);

// @ts-expect-error A numeric reference cannot be used as a boolean condition.
conditional("invalid", count, [step], [step]);
