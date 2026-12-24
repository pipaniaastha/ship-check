# Ship Check

Finds small mistakes left behind on live web pages and lists them in a simple report, with a suggested fix for each.

It checks two AI ROI pages on ctaio.dev first, then 20 more English pages spread across the sitemap. It looks at visible text for:

- raw escape codes such as `\u2019`
- `undefined`, `NaN` and `[object Object]`
- unfilled `{{placeholders}}`
- internal notes such as "SEO-indexable fallback"
- grammar slips such as "1 months"

It also flags pages with no title or description. It only reads pages, follows robots.txt and makes at most one request per second.

## Run it

You need Node 18 or newer. There is nothing to install.

```sh
node check.mjs            # check the pages, then write findings.json and index.html
node check.mjs --report   # rebuild index.html from findings.json, no network
```

Open `index.html` in a browser to read the report.

To change the results, edit `findings.json`, then run the `--report` command:

- **Hide a false alarm:** set `"falseAlarm": true` on it.
- **Add something you found by hand:** copy an existing entry, change the details, and set `"manual": true`. Add a `"why"` if it needs explaining.

Both are kept the next time you check the pages.

To check another site, change `ORIGIN` and `FIRST` at the top of `check.mjs`.

## What it can't catch

- **Anything that depends on JavaScript.** It reads the page as the server sends it. It misses mistakes that appear after scripts run, and can flag text that scripts later replace.
- **Text hidden or added by a stylesheet**, or text inside images.
- **Wrong facts, broken links, layout problems and most spelling or grammar.** It only knows the patterns listed above.
- **Meaning.** An article about TODO comments looks the same as a forgotten TODO, so review the results before sharing them.
- **Pages outside the sample.** A clean result covers only the pages listed in the report.
