import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { docsSchema } from '@astrojs/starlight/schema';
import { generateDocsId, normalizeDocsBase } from '@syntax-syllogism/docs-theme';

export const collections = {
  docs: defineCollection({
    // docsGlobLoader, minus docs/evidence/: aloop run evidence, not published docs.
    loader: glob({
      base: normalizeDocsBase('../docs'),
      pattern: ['**/*.md', '!evidence/**'],
      generateId: generateDocsId,
    }),
    schema: docsSchema(),
  }),
};
