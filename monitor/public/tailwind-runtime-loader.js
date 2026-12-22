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

  // one promise per page — the second document opened reuses it, and the runtime is never started twice
  var pending = null;

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var el = document.createElement("script");
      el.src = src;
      // classic, in insertion order → the theme global exists before the runtime reads it
      el.async = false;
      el.addEventListener("load", function () {
        resolve();
      });
      el.addEventListener("error", function () {
        reject(new Error(src + " did not load"));
      });
      document.head.appendChild(el);
    });
  }

  // a script's failure as a value, so one failed script never hides how the other ended
  // load fires for a script that does not parse or throws, too → the global it defines is the proof that it ran
  function settle(src, globalName) {
    return loadScript(src).then(
      function () {
        return window[globalName] ? null : new Error(src + " loaded but did not run");
      },
      function (err) {
        return err;
      },
    );
  }

  // The client has no error reporter, so one console line is the accepted way to say a script failed here
  // (mermaid-elk-loader.js does the same). The line names the file and what the reader sees.
  function warn(failure, seen) {
    console.warn("[tailwind-runtime-loader] " + failure.message + " — " + seen);
  }

  window.ensureDocTailwind = function () {
    if (pending) return pending;
    pending = Promise.all([settle(CONFIG_SRC, "TAILWIND_CONFIG"), settle(RUNTIME_SRC, "tailwind")]).then(function (failures) {
      var configFailure = failures[0];
      var runtimeFailure = failures[1];
      if (runtimeFailure) {
        // nothing writes the missing rules: the document renders from the static CSS alone
        warn(runtimeFailure, "the document's own utility classes stay unstyled");
      } else if (configFailure) {
        // the runtime builds on a config assignment, not when it starts → an empty one draws its default theme at once
        window.tailwind.config = {};
        // its sheet covers every class on the page and lands last in <head> → the shell's own fonts change too
        warn(configFailure, "Tailwind's default theme, not the monitor's, now styles the whole page, the document included");
      } else {
        // assigning config makes the runtime rebuild with the shell's theme (its proxy setter regenerates)
        window.tailwind.config = window.TAILWIND_CONFIG;
      }
    });
    return pending;
  };
})();
