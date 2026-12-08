// Izrada web-dijela aplikacije u mapu www/ (Capacitor je zatim pakira u APK)
import * as esbuild from "esbuild";
import fs from "fs";
import path from "path";

const dev = process.argv.includes("--dev");
const out = "www";
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out + "/leaflet", { recursive: true });

const common = { bundle: true, minify: !dev, sourcemap: dev, target: ["chrome90"], legalComments: "none", logLevel: "info" };
await esbuild.build({ ...common, entryPoints: ["src/main.js"], outfile: `${out}/app.js`, format: "iife" });
await esbuild.build({ ...common, entryPoints: ["src/engine/worker.js"], outfile: `${out}/worker.js`, format: "iife" });

fs.copyFileSync("src/index.html", `${out}/index.html`);
fs.copyFileSync("src/style.css", `${out}/style.css`);
fs.cpSync("src/fonts", `${out}/fonts`, { recursive: true });
fs.copyFileSync("node_modules/leaflet/dist/leaflet.css", `${out}/leaflet/leaflet.css`);
fs.cpSync("node_modules/leaflet/dist/images", `${out}/leaflet/images`, { recursive: true });

// Za isprobavanje u pregledniku: ZET ne dopušta izravan pristup iz preglednika (CORS),
// pa se koristi lokalna kopija voznog reda iz poslužiteljskog projekta.
if (dev) {
  const zip = ["../data/gtfs.zip", "dev/gtfs.zip"].find((p) => fs.existsSync(p));
  if (zip) {
    fs.mkdirSync(`${out}/dev`, { recursive: true });
    fs.copyFileSync(zip, `${out}/dev/gtfs.zip`);
    console.log("dev: vozni red kopiran iz", path.resolve(zip));
  } else console.log("dev: nema lokalnog gtfs.zip — stavite ga u mobile/dev/gtfs.zip");
}
