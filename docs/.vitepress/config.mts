import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitepress";

/**
 * Project site on GitHub Pages:
 *   https://harsha09.github.io/spec-driven-development/
 */
const base = process.env.DOCS_BASE || "/spec-driven-development/";
const siteOrigin = "https://harsha09.github.io";
const siteUrl = `${siteOrigin}/spec-driven-development`;
const siteName = "sdd — Spec-Driven Development CLI";
const defaultDescription =
  "sdd is a local Spec-Driven Development CLI from Structured Vibe Coding (@structured-vibe-coding/cli). Keep intent and progress in git—not only in chat. Copilot, Claude Code, Grok, Ollama, and Kilo Code.";
const ogImage = `${siteUrl}/og.jpg`;

/** Keep JSON-LD softwareVersion aligned with the published CLI package. */
const docsDir = dirname(fileURLToPath(import.meta.url));
const cliPkg = JSON.parse(
  readFileSync(join(docsDir, "../../packages/cli/package.json"), "utf8"),
) as { version: string };
const softwareVersion = cliPkg.version;

/** Ensure sitemap locs include the GitHub Pages project base path. */
function withProjectBase(url: string): string {
  try {
    const parsed = new URL(url, siteOrigin);
    let path = parsed.pathname;
    if (!path.startsWith("/spec-driven-development")) {
      path =
        path === "/" || path === ""
          ? "/spec-driven-development/"
          : `/spec-driven-development${path.startsWith("/") ? path : `/${path}`}`;
    }
    if (!path.endsWith("/") && !/\.[a-z0-9]+$/i.test(path)) {
      path += "/";
    }
    return `${siteOrigin}${path}`;
  } catch {
    return url;
  }
}

export default defineConfig({
  title: siteName,
  titleTemplate: ":title · sdd",
  description: defaultDescription,
  base,
  cleanUrls: true,
  lastUpdated: true,
  ignoreDeadLinks: "localhostLinks",
  lang: "en-US",
  appearance: true,

  // Discoverable by search engines (emitted as sitemap.xml)
  sitemap: {
    hostname: siteOrigin,
    transformItems(items) {
      return items.map((item) => ({
        ...item,
        url: withProjectBase(item.url),
      }));
    },
  },

  head: [
    ["meta", { name: "theme-color", content: "#0f172a" }],
    ["meta", { name: "author", content: "Structured Vibe Coding" }],
    [
      "meta",
      {
        name: "keywords",
        content:
          "sdd, spec-driven development, Spec-Driven Development CLI, AI coding agent, keep AI decisions in git, structured vibe coding, local SDD, greenfield, MCP sources, Copilot, Claude Code, Grok, Ollama, Kilo Code",
      },
    ],
    ["meta", { name: "robots", content: "index, follow" }],

    // Open Graph
    ["meta", { property: "og:type", content: "website" }],
    ["meta", { property: "og:site_name", content: siteName }],
    ["meta", { property: "og:locale", content: "en_US" }],
    ["meta", { property: "og:url", content: `${siteUrl}/` }],
    ["meta", { property: "og:title", content: siteName }],
    ["meta", { property: "og:description", content: defaultDescription }],
    ["meta", { property: "og:image", content: ogImage }],
    ["meta", { property: "og:image:alt", content: "sdd — Spec-Driven Development for AI coding agents" }],

    // Twitter
    ["meta", { name: "twitter:card", content: "summary_large_image" }],
    ["meta", { name: "twitter:title", content: siteName }],
    ["meta", { name: "twitter:description", content: defaultDescription }],
    ["meta", { name: "twitter:image", content: ogImage }],

    // JSON-LD: SoftwareApplication + WebSite
    [
      "script",
      { type: "application/ld+json" },
      JSON.stringify({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "WebSite",
            name: siteName,
            url: siteUrl,
            description: defaultDescription,
            inLanguage: "en-US",
          },
          {
            "@type": "SoftwareApplication",
            name: "sdd",
            alternateName: [
              "Structured Vibe Coding",
              "spec-driven-development",
              "Spec-Driven Development CLI",
              "@structured-vibe-coding/cli",
            ],
            applicationCategory: "DeveloperApplication",
            operatingSystem: "macOS, Linux, Windows",
            description: defaultDescription,
            url: siteUrl,
            downloadUrl: "https://www.npmjs.com/package/@structured-vibe-coding/cli",
            image: ogImage,
            softwareVersion,
            license: "https://opensource.org/licenses/MIT",
            offers: {
              "@type": "Offer",
              price: "0",
              priceCurrency: "USD",
            },
            author: {
              "@type": "Organization",
              name: "Structured Vibe Coding",
              url: "https://github.com/harsha09/spec-driven-development",
            },
          },
        ],
      }),
    ],
  ],

  transformPageData(pageData) {
    const path = pageData.relativePath.replace(/(^|\/)index\.md$/, "$1").replace(/\.md$/, "");
    const urlPath = path === "" || path === "index" ? "/" : `/${path}/`;
    const pageUrl = `${siteUrl}${urlPath === "/" ? "/" : urlPath}`;
    const title = pageData.title
      ? `${pageData.title} · sdd`
      : siteName;
    const description =
      pageData.description || pageData.frontmatter?.description || defaultDescription;

    pageData.frontmatter.head ??= [];
    pageData.frontmatter.head.push(
      ["meta", { property: "og:title", content: title }],
      ["meta", { property: "og:description", content: description }],
      ["meta", { property: "og:url", content: pageUrl }],
      ["meta", { property: "og:image", content: ogImage }],
      ["meta", { name: "twitter:title", content: title }],
      ["meta", { name: "twitter:description", content: description }],
      ["meta", { name: "twitter:image", content: ogImage }],
      ["link", { rel: "canonical", href: pageUrl }],
    );
  },

  themeConfig: {
    siteTitle: "sdd",
    nav: [
      { text: "Start (10 min)", link: "/tutorials/first-change" },
      { text: "Roles", link: "/guides/roles" },
      {
        text: "Guides",
        items: [
          { text: "Roles and duties", link: "/guides/roles" },
          { text: "Everyday loop", link: "/guides/everyday-loop" },
          { text: "Simple feature", link: "/guides/simple-feature" },
          { text: "New product", link: "/guides/greenfield" },
          { text: "Enterprise", link: "/guides/enterprise" },
          { text: "Skill pack", link: "/guides/skills" },
          { text: "Personas and data guard", link: "/guides/personas-and-data-guard" },
          { text: "Set up AI", link: "/guides/agents" },
        ],
      },
      {
        text: "Look up",
        items: [
          { text: "Commands", link: "/reference/cli" },
          { text: "Search providers", link: "/reference/search-providers" },
          { text: "Workflows", link: "/reference/workflows" },
          { text: "AI hosts", link: "/reference/agents" },
          { text: "Folders", link: "/reference/layout" },
        ],
      },
      {
        text: "npm",
        link: "https://www.npmjs.com/package/@structured-vibe-coding/cli",
      },
      {
        text: "GitHub",
        link: "https://github.com/harsha09/spec-driven-development",
      },
    ],

    sidebar: [
      {
        text: "Start here",
        items: [
          { text: "Home", link: "/" },
          { text: "Start in 10 minutes", link: "/tutorials/first-change" },
        ],
      },
      {
        text: "Do the work",
        items: [
          { text: "Roles and duties", link: "/guides/roles" },
          { text: "Everyday loop", link: "/guides/everyday-loop" },
          { text: "Simple feature", link: "/guides/simple-feature" },
          { text: "New product", link: "/guides/greenfield" },
          { text: "Enterprise", link: "/guides/enterprise" },
          { text: "Skill pack", link: "/guides/skills" },
          { text: "Personas and data guard", link: "/guides/personas-and-data-guard" },
          { text: "Set up your AI", link: "/guides/agents" },
        ],
      },
      {
        text: "Learn more",
        items: [
          { text: "Change packs & memory", link: "/concepts/change-packs" },
          { text: "Improve notes (refine)", link: "/guides/refine" },
          { text: "MCP sources (org/AST)", link: "/guides/mcp" },
          { text: "Code context (local AST)", link: "/guides/code-context" },
          { text: "Customize workflows", link: "/guides/customize" },
        ],
      },
      {
        text: "Look up",
        items: [
          { text: "Commands", link: "/reference/cli" },
          { text: "Search providers", link: "/reference/search-providers" },
          { text: "Workflows", link: "/reference/workflows" },
          { text: "AI hosts", link: "/reference/agents" },
          { text: "Folders", link: "/reference/layout" },
        ],
      },
      {
        text: "Maintainers",
        items: [
          { text: "Scenario evaluation", link: "/scenarios/evaluation" },
          { text: "CI / CD", link: "/maintainers/ci-cd" },
          { text: "Prompts and reply kinds", link: "/maintainers/prompts" },
        ],
      },
    ],

    socialLinks: [
      {
        icon: "github",
        link: "https://github.com/harsha09/spec-driven-development",
      },
    ],

    search: {
      provider: "local",
      options: {
        detailedView: true,
      },
    },

    editLink: {
      pattern:
        "https://github.com/harsha09/spec-driven-development/edit/main/docs/:path",
      text: "Edit this page",
    },

    footer: {
      message:
        'MIT Licensed · <a href="https://www.npmjs.com/package/@structured-vibe-coding/cli">npm: @structured-vibe-coding/cli</a> · <a href="https://github.com/harsha09/spec-driven-development">GitHub</a>',
      copyright: "sdd — Structured Vibe Coding",
    },

    outline: { level: [2, 3] },
  },
});
