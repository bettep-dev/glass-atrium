// Tailwind runtime on demand — window.ensureDocTailwind() starts the vendored Play runtime once, for the document viewer.
//
// The shell styles itself from public/styles/tailwind.css, compiled ahead of time from the classes in public/src
// (npm run build:css). A stored HTML document is different: an agent wrote its markup, so its utility classes
// (bg-zinc-950, grid-cols-3, …) are in no source file the build scans. The viewer mounts that markup in the page
// and calls this function; the runtime then scans the live DOM and writes the missing rules into a <style>.
// Screens without such a document never download or run its 400 KB.
//
// Both files are same-origin repository copies (script-src 'self'): the runtime's bytes are pinned by
// assets/vendor/tailwindcss-play-cdn.provenance.json, the theme is public/tailwind-config.js — the same file
// the static build compiles, so a utility resolves to the same value from either source.
(function () {
  "use strict";

  var CONFIG_SRC = "tailwind-config.js";
  var RUNTIME_SRC = "assets/vendor/tailwindcss-play-cdn-3.4.17.min.js";

  // shared by the documents opened while the scripts are on their way and by every one after both ran
  var pending = null;

  // Resolves to what went wrong, or null: a value, so one failed script never hides how the other ended.
  function getScriptFailure(src, globalName) {
    // a script that ran is never inserted again → the runtime starts once per page
    if (window[globalName]) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var el = document.createElement("script");
      el.src = src;
      // classic, in insertion order → the theme global exists before the runtime reads it
      el.async = false;
      el.addEventListener("load", function () {
        // load fires for a script that does not parse or throws, too → the global it defines is the proof that it ran
        resolve(window[globalName] ? null : src + " loaded but did not run");
      });
      el.addEventListener("error", function () {
        resolve(src + " did not load");
      });
      document.head.appendChild(el);
    });
  }

  // The client has no error reporter, so one console line is the accepted way to say a script failed here
  // (mermaid-elk-loader.js does the same). The line names the file and what the reader sees.
  function warn(failure, seen) {
    console.warn("[tailwind-runtime-loader] " + failure + " — " + seen);
  }

  window.ensureDocTailwind = function () {
    if (pending) return pending;
    pending = Promise.all([
      getScriptFailure(CONFIG_SRC, "TAILWIND_CONFIG"),
      getScriptFailure(RUNTIME_SRC, "tailwind"),
    ]).then(function (failures) {
      var configFailure = failures[0];
      var runtimeFailure = failures[1];
      // a load that failed is forgotten once it has ended → the next document asks again for what is missing
      if (configFailure || runtimeFailure) pending = null;
      if (runtimeFailure) {
        // nothing writes the missing rules: the document renders from the static CSS alone
        warn(runtimeFailure, "the document's own utility classes stay unstyled");
        return;
      }
      // the runtime builds on a config assignment, not when it starts → without the theme, an empty one draws its default at once
      window.tailwind.config = configFailure ? {} : window.TAILWIND_CONFIG;
      if (configFailure) {
        // its sheet covers every class on the page and lands last in <head> → the shell's own fonts change too
        warn(configFailure, "Tailwind's default theme, not the monitor's, now styles the whole page, the document included");
      }
    });
    return pending;
  };
})();
