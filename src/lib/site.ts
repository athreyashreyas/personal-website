import yaml from 'js-yaml';
import { z } from 'astro/zod';
// Imported as text rather than read with fs so Vite tracks it as a module
// dependency: saving the file while `npm start` is running reloads the pages
// that use it. Same pattern as lib/ordering.ts.
import source from '../content/site.yaml?raw';

/**
 * The short text around the site's content — headings, subtitles, nav labels,
 * footer links, meta descriptions, social-card lines — read from one file,
 * src/content/site.yaml, so changing a heading never means opening a template.
 *
 * Validated up front so a typo in the YAML fails with the name of the key that
 * is wrong, instead of an `undefined` quietly rendering as an empty heading.
 */
const link = z.object({ label: z.string(), href: z.string() });
const page = z.object({
  title: z.string(),
  heading: z.string(),
  subtitle: z.string().optional(),
  description: z.string().optional(),
  card: z.string(),
});

const schema = z.object({
  name: z.string(),
  description: z.string(),
  nav: z.array(link).min(1),
  footer: z.object({
    github: z.string().url(),
    linkedin: z.string().url(),
    email: z.string().email(),
    resume: z.string().url(),
  }),
  pages: z.object({
    home: z.object({ card: z.string(), cardEyebrow: z.string() }),
    about: page,
    writing: page.extend({ tagLink: z.string(), empty: z.string() }),
    projects: page,
    recommendations: page.extend({ tagLink: z.string(), empty: z.string() }),
    lab: page,
    tags: page,
    notFound: page.omit({ card: true }).extend({
      eyebrow: z.string(),
      homeLink: z.string(),
      links: z.array(link.extend({ note: z.string() })),
    }),
  }),
});

function load() {
  let raw: unknown;
  try {
    raw = yaml.load(source);
  } catch (err) {
    throw new Error(
      `src/content/site.yaml is not valid YAML.\n${(err as Error).message}\n` +
        `Tip: wrap a value in "quotes" if it contains a colon, or starts with a quote.`,
    );
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues
      .map((i) => `  · ${i.path.join('.') || '(top level)'}: ${i.message}`)
      .join('\n');
    throw new Error(`src/content/site.yaml has a problem:\n${problems}`);
  }
  return result.data;
}

export const site = load();
export type Site = typeof site;
