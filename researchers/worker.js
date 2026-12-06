// Runs the Python checker in the background, so the page stays responsive.
// Python itself comes from Pyodide; the checker comes from checker_bundle.zip (built by build_web.py).

const PYODIDE_VERSION = "0.27.7";
const params = new URL(self.location.href).searchParams;
const PYODIDE_BASE = params.get("pyodide") || `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;
const BUNDLE_VERSION = params.get("v") || "";

importScripts(PYODIDE_BASE + "pyodide.js");

let py = null;

async function start() {
  const pyodide = await loadPyodide({ indexURL: PYODIDE_BASE });
  postMessage({ type: "progress", text: "Loading document tools…" });
  await pyodide.loadPackage(["lxml", "pyyaml", "typing-extensions"]);   // pypdf comes in the bundle

  postMessage({ type: "progress", text: "Loading the checker…" });
  // "no-cache": always ask the server whether the bundle changed (cheap when it has not), so an update
  // shows up on the next visit instead of an older copy being reused from the browser cache
  const response = await fetch(`checker_bundle.zip${BUNDLE_VERSION ? "?v=" + BUNDLE_VERSION : ""}`, { cache: "no-cache" });
  if (!response.ok) throw new Error(`checker_bundle.zip could not be loaded (${response.status})`);
  pyodide.unpackArchive(await response.arrayBuffer(), "zip", { extractDir: "/checker" });
  pyodide.runPython(`
import sys, os
sys.path.insert(0, "/checker")
os.makedirs("/tmp/uploads", exist_ok=True)
import web_entry
`);
  py = pyodide;
}

const ready = start();

function call(fn, ...args) {
  return py.globals.get("web_entry")[fn](...args);
}

self.onmessage = async (event) => {
  const { id, fn, args } = event.data;
  try {
    await ready;
    let result;
    if (fn === "check") {
      // args: [files: [{name, data: ArrayBuffer}], profileJson, dismissedJson]
      const [files, profileJson, dismissedJson] = args;
      py.runPython(`
import shutil, os
shutil.rmtree("/tmp/uploads", ignore_errors=True)
os.makedirs("/tmp/uploads")
`);
      const list = files.map((f, i) => {
        const ext = (f.name.match(/\.[a-z0-9]+$/i) || [".docx"])[0].toLowerCase();
        const path = `${i + 1}${ext}`;     // stored under a simple name; the report uses the real one
        py.FS.writeFile(`/tmp/uploads/${path}`, new Uint8Array(f.data));
        return { path, name: f.name };
      });
      const out = JSON.parse(call("check", JSON.stringify(list), profileJson, dismissedJson || "[]"));
      const report = out.report ? py.FS.readFile(out.report).buffer : null;
      const word = out.word ? py.FS.readFile(out.word).buffer : null;
      result = { results: out.results, report, word };
      postMessage({ id, ok: true, result }, [report, word].filter(Boolean));
      return;
    }
    if (fn === "refs_extract" || fn === "refs_report") {
      // refs_extract: args [files: [{name, data}], text]; refs_report: args [resultsJson, sourceName]
      let callArgs = args;
      if (fn === "refs_extract") {
        const [files, text] = args;
        py.runPython(`
import shutil, os
shutil.rmtree("/tmp/uploads", ignore_errors=True)
os.makedirs("/tmp/uploads")
`);
        const list = (files || []).map((f, i) => {
          const ext = (f.name.match(/\.[a-z0-9]+$/i) || [".docx"])[0].toLowerCase();
          py.FS.writeFile(`/tmp/uploads/${i + 1}${ext}`, new Uint8Array(f.data));
          return { path: `${i + 1}${ext}`, name: f.name };
        });
        callArgs = [JSON.stringify(list), text || ""];
      }
      const out = call(fn, ...callArgs);
      if (fn === "refs_report") {
        const paths = JSON.parse(out);
        const report = py.FS.readFile(paths.report).buffer, word = py.FS.readFile(paths.word).buffer;
        postMessage({ id, ok: true, result: { report, word } }, [report, word]);
        return;
      }
      postMessage({ id, ok: true, result: out });
      return;
    }
    if (fn === "rf_extract") {
      py.runPython(`
import shutil, os
shutil.rmtree("/tmp/uploads", ignore_errors=True)
os.makedirs("/tmp/uploads")
`);
      const list = (args[0] || []).map((f, i) => {
        const ext = (f.name.match(/\.[a-z0-9]+$/i) || [".docx"])[0].toLowerCase();
        py.FS.writeFile(`/tmp/uploads/${i + 1}${ext}`, new Uint8Array(f.data));
        return { path: `${i + 1}${ext}`, name: f.name };
      });
      postMessage({ id, ok: true, result: call("rf_extract", JSON.stringify(list)) });
      return;
    }
    if (fn === "rf_pulse") {
      postMessage({ id, ok: true, result: await call(fn, ...args) });
      return;
    }
    if (fn === "rf_find") {
      const progress = (step, total, text) => postMessage({ type: "rf-progress", step, total, text });
      postMessage({ id, ok: true, result: await call(fn, ...args, progress) });
      return;
    }
    if (fn === "rf_report") {
      const paths = JSON.parse(call(fn, ...args));
      const report = py.FS.readFile(paths.report).buffer, word = py.FS.readFile(paths.word).buffer;
      postMessage({ id, ok: true, result: { report, word } }, [report, word]);
      return;
    }
    if (fn === "ids_extract") {
      // args: [files: [{name, data}]]
      py.runPython(`
import shutil, os
shutil.rmtree("/tmp/uploads", ignore_errors=True)
os.makedirs("/tmp/uploads")
`);
      const list = (args[0] || []).map((f, i) => {
        const ext = (f.name.match(/\.[a-z0-9]+$/i) || [".docx"])[0].toLowerCase();
        py.FS.writeFile(`/tmp/uploads/${i + 1}${ext}`, new Uint8Array(f.data));
        return { path: `${i + 1}${ext}`, name: f.name };
      });
      postMessage({ id, ok: true, result: call("ids_extract", JSON.stringify(list)) });
      return;
    }
    if (fn === "ids_check" || fn === "ids_network") {
      // Python looks people up itself (through the browser's fetch) and reports progress as it goes
      const progress = (done, total, who) => postMessage({ type: "ids-progress", done, total, who });
      const out = await (fn === "ids_check" ? call(fn, ...args, progress) : call(fn, ...args));
      postMessage({ id, ok: true, result: out });
      return;
    }
    if (fn === "ids_report") {
      const paths = JSON.parse(call(fn, ...args));
      const report = py.FS.readFile(paths.report).buffer, word = py.FS.readFile(paths.word).buffer;
      postMessage({ id, ok: true, result: { report, word } }, [report, word]);
      return;
    }
    if (fn === "studio_export") {
      const path = call(fn, ...args);
      const word = py.FS.readFile(path).buffer;
      postMessage({ id, ok: true, result: { word } }, [word]);
      return;
    }
    if (fn === "studio_sheet") {
      // args: [{name, data: ArrayBuffer}, sheetName]
      const ext = (args[0].name.match(/\.[a-z0-9]+$/i) || [".xlsx"])[0].toLowerCase();
      py.FS.writeFile("/tmp/studio_sheet" + ext, new Uint8Array(args[0].data));
      postMessage({ id, ok: true, result: call(fn, "/tmp/studio_sheet" + ext, args[1] || "") });
      return;
    }
    if (fn === "studio_import") {
      // args: [{name, data: ArrayBuffer}]
      py.FS.writeFile("/tmp/studio_import.docx", new Uint8Array(args[0].data));
      postMessage({ id, ok: true, result: call(fn, "/tmp/studio_import.docx") });
      return;
    }
    result = call(fn, ...args);
    postMessage({ id, ok: true, result });
  } catch (err) {
    postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};

ready.then(
  () => postMessage({ type: "ready" }),
  (err) => postMessage({ type: "failed", error: String(err && err.message || err) }),
);
