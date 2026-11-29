# Public design and browser checks

The home page follows one editorial layout. A photographic book opens at its spine. Touching the portrait sheet turns a curved page built from the photograph, changes the passage printed on the book, and tears a new sheet from the binding. Its paper colors were sampled from the right leaf. The home ends with three centered numerals that open individual course pages. The Courses link opens a separate editorial index with a short introduction and a description for each year. The bilingual teacher profile has its own page.

## Design references

- Editorial supplied the serif hierarchy, ivory paper, measured spacing and thin rules. Storytelling supplied the sequence from opening the book through releasing the sheets and selecting a course. Both skills were installed from the same pinned release. [Editorial](https://github.com/bergside/awesome-design-skills/tree/f631a09b4fcc0166f2e2c1a8c81906ef680c57e8/skills/editorial) · [Storytelling](https://github.com/bergside/awesome-design-skills/tree/f631a09b4fcc0166f2e2c1a8c81906ef680c57e8/skills/storytelling)
- Apple Books, Penguin and Nagwa supplied earlier reference points for editorial hierarchy, browsable collections and access by academic year. [Apple Books](https://www.apple.com/apple-books/) · [Penguin Books](https://www.penguin.co.uk/) · [Nagwa Egypt](https://www.nagwa.com/en/eg/)
- The [quotation catalog](../apps/web/lib/wisdom.json) records the English text, author or traditional attribution, work and primary source URL for each of 100 entries. Representative sources include the Folger editions, the Library of Congress edition of Aesop and primary-text transcriptions of Dickinson and Douglass. Translator names appear on selected translated entries. [Folger](https://www.folger.edu/explore/shakespeares-works/as-you-like-it/read/2/7/) · [Aesop](https://www.loc.gov/static/collections/childrens-book-selections/articles-and-essays/aesop/007.html) · [Dickinson](https://dev.gutenberg.org/cache/epub/2679/pg2679-images.html) · [Douglass](https://maap.columbia.edu/content/lessons/resistance_determination/TCMAAP_FDouglass.pdf)

The [book cutout](../apps/web/public/open-book-editorial.webp) was generated with built-in ImageGen and exported as a transparent WebP. The prompt called for an open English textbook with ivory pages, subtle ink-blue illustrations, an ultramarine cover, a narrow ribbon and a clear spine for the two animated halves. The excerpts and the torn edges are rendered in HTML and CSS.

## Motion and local evidence

The book opens over two seconds. A tap or keyboard activation turns the current sheet at any time between page animations. Auto-advance moves every eleven seconds while the scene is visible. A separate pause action appears on keyboard focus. Reduced motion swaps the quote immediately on activation. A turn uses the existing book WebP for its page surface and draws for about 1.3 seconds. The 100 quotes use about 4.1 KB of Brotli-compressed text data in isolation. Source URLs remain on the server side.

Desktop pointer and keyboard selection expand the target course number. Native cross-document transitions carry the selected number across the course index and detail routes and animate the visit to the teacher profile.

Run `node scripts/visual-smoke.mjs` against the local production build. Set `ZIAD_PLAYWRIGHT_ENTRY` (an installed Playwright `index.mjs`) and `ZIAD_CHROME_PATH` first. The script writes screenshots under `.artifacts/editorial-qa/` and checks the painted page, changed book contents, full quote cycle, centered numerals, responsive EN/AR layouts, touch navigation and transitions. Visual evidence from actual Safari devices is still needed for release.
