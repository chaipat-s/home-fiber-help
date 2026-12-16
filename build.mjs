// Builds the static customer page into docs/ (GitHub Pages serves that folder).
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const out = "docs";
const v = Date.now().toString(36);
rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/worklets`, { recursive: true });
await build({ entryPoints: ["src/main.js"], bundle: true, format: "esm", target: "es2020", minify: true, outfile: `${out}/app.js`, loader: { ".json": "json" }, define: { __BUILD__: JSON.stringify(v) } });
// The SDK loads its audio worklets next to the bundle (new URL("./worklets/…", import.meta.url)).
for (const f of ["microphone.js", "playback.js"]) cpSync(`node_modules/@wonderful/web/voice/worklets/${f}`, `${out}/worklets/${f}`);
// Engine L mic worklet (16 kHz PCM16 for Gemini Live).
cpSync("src/live/mic-worklet.js", `${out}/worklets/live-mic.js`);
cpSync("src/style.css", `${out}/style.css`);
cpSync("src/fonts", `${out}/fonts`, { recursive: true });
cpSync("src/brand", `${out}/brand`, { recursive: true });
writeFileSync(`${out}/index.html`, readFileSync("src/index.html", "utf8").replaceAll("__V__", v));
writeFileSync(`${out}/.nojekyll`, "");
console.log(`built ${out}/ (v ${v})`);
