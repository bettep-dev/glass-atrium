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

  // the viewer's page: the document stands in this box, and styles/tailwind.css carries the reset
  var VIEWER_PAGE = { box: ".doc-fs-body-inner", preflight: false };

  // the name under which the vendored runtime stores the page's class names and reads them back: one space between two, each taken whole
  var CLASS_NAMES_KEY = "/template.html";

  var CLOSERS = { "(": ")", "[": "]" };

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

  /**
   * The theme as the runtime takes it up: every rule it writes for a class is tied to the box, so it reaches what
   * the box holds and nothing else. :where() adds no weight → a utility keeps its rank against every other rule.
   * The runtime ties utilities only → its reset is the page's own choice, and the container component comes from addContainer.
   */
  function getDocConfig(theme, page) {
    return Object.assign({}, theme, {
      important: ":where(" + page.box + ")",
      corePlugins: { preflight: page.preflight, container: false },
      plugins: [addContainer],
    });
  }

  // Tailwind's own container component, registered as one that takes the tie
  function addContainer(api) {
    var widths = Object.values(api.theme("screens")).map(function (width) {
      var rule = {};
      rule["@media (min-width: " + width + ")"] = { ".container": { "max-width": width } };
      return rule;
    });
    api.addComponents([{ ".container": { width: "100%" } }].concat(widths), { respectImportant: true });
  }

  // Every class name on the page passes here on its way into the runtime, a diagram's labels while it is drawn included.
  function setClassNameGate() {
    var names = "";
    Object.defineProperty(window, CLASS_NAMES_KEY, {
      get: function () {
        return names;
      },
      set: function (found) {
        names = found.split(" ").filter(isDocClass).join(" ");
      },
    });
  }

  // a brace ends a rule · a url( left open ends the runtime's whole build, the rules of every other class with it
  function isDocClass(name) {
    return !/[{}]|url\([^)\]]*(\]|$)/.test(name) && getVariants(name).every(isDocVariant);
  }

  // "md:hover:flex" → ["md", "hover"], split where the runtime splits: at a ":" outside brackets that no "\\" precedes
  function getVariants(name) {
    var variants = [];
    var open = [];
    var start = 0;
    var isEscaped = false;
    for (var i = 0; i < name.length; i++) {
      var ch = name[i];
      if (ch === ":" && open.length === 0 && !isEscaped) {
        variants.push(name.slice(start, i));
        start = i + 1;
      }
      isEscaped = !isEscaped && ch === "\\";
      if (CLOSERS[ch]) open.push(CLOSERS[ch]);
      else if (ch === open[open.length - 1]) open.pop();
    }
    return variants;
  }

  /**
   * A variant written in brackets is a selector or a condition of the document's own. It passes when it stays on the
   * element and what that holds: "&" at its start and nowhere else ([&_p], group-[.open], has-[img]), or a condition
   * ([@media_print], min-[900px]).
   */
  function isDocVariant(variant) {
    if (variant.indexOf("[") < 0) return true;
    var parts = /^([a-z-]+-)?\[(.+)\](\/[\w-]+)?$/.exec(variant);
    if (!parts || !isClosedText(parts[2])) return false;
    if (/^\[?@?supports/.test(variant) && !isNamedCondition(parts[2])) return false;
    var isNamed = parts[1] !== undefined;
    return parts[2].lastIndexOf("&") <= 0 && (isNamed || /^(&|@(media|supports|container)(?![a-z-]))/.test(parts[2]));
  }

  // "(:x)" and "( )" name no property → such a support condition ends the runtime's whole build, too
  function isNamedCondition(text) {
    return !/^[\s_]*(:|$)|(?<!selector)\([\s_]*[:)]/.test(text);
  }

  // True when every quote and bracket in the text closes, in order, and nothing in it hides where a selector ends.
  function isClosedText(text) {
    if (/[;\\]|\/\*/.test(text)) return false;
    var rest = text.replace(/"[^"]*"|'[^']*'/g, "");
    if (/["']|\[[^\]]*,/.test(rest)) return false;
    for (var before = ""; before !== rest; ) {
      before = rest;
      rest = rest.replace(/\([^()[\]]*\)|\[[^()[\]]*\]/g, "");
    }
    return !/[()[\]]/.test(rest);
  }

  setClassNameGate();

  /**
   * Starts the runtime for the page's document; the first call that succeeds decides for the page.
   * @param page - where the document stands, the viewer when left out. `box` is the selector of an element around it
   *   ("html" on a page that is the document itself); `preflight` is true when no sheet of the page holds Tailwind's reset.
   */
  window.ensureDocTailwind = function (page) {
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
      window.tailwind.config = getDocConfig(configFailure ? {} : window.TAILWIND_CONFIG, page || VIEWER_PAGE);
      if (configFailure) warn(configFailure, "Tailwind's default theme, not the monitor's, now styles the document");
    });
    return pending;
  };
})();
