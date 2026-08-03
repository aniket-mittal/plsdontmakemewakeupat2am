/**
 * Selectors for the EMS room request form.
 *
 * EMS is an ASP.NET WebForms app, so control IDs look like
 * `ctl00_ContentPlaceHolder1_...`. Those IDs vary between EMS installations
 * and change when Haas edits the template, so nothing here is hardcoded on
 * faith. Each entry is a list of candidates tried in order, most specific
 * first, falling back to role/label lookups that survive template edits.
 *
 * Run `npm run discover` against the live page to print the real IDs and
 * paste them into the `exact` arrays below.
 */
export const SELECTORS = {
  dateField: {
    exact: [],
    fallback: [
      'input[id*="Date" i]:not([type="hidden"])',
      'input[name*="Date" i]:not([type="hidden"])',
      '#txtDate',
    ],
  },
  startTime: {
    exact: [],
    fallback: [
      'select[id*="StartTime" i]',
      'input[id*="StartTime" i]',
      'select[id*="TimeStart" i]',
    ],
  },
  endTime: {
    exact: [],
    fallback: [
      'select[id*="EndTime" i]',
      'input[id*="EndTime" i]',
      'select[id*="TimeEnd" i]',
    ],
  },
  searchButton: {
    exact: [],
    fallback: [
      'input[id*="Search" i][type="submit"]',
      'a[id*="Search" i]',
      'button:has-text("Search")',
      'input[value="Search" i]',
    ],
  },
  // The list of available rooms returned after a search.
  roomRows: {
    exact: [],
    fallback: ['table[id*="Results" i] tr', 'div[id*="Results" i] tr', '.searchResults tr'],
  },
  submitButton: {
    exact: [],
    fallback: [
      'input[id*="Submit" i][type="submit"]',
      'button:has-text("Submit")',
      'input[value*="Submit" i]',
    ],
  },
};

/**
 * Resolve the first selector that actually matches something on the page.
 * Returns a Playwright Locator, or null when every candidate misses.
 */
export async function resolve(page, key) {
  const spec = SELECTORS[key];
  if (!spec) throw new Error(`Unknown selector key: ${key}`);

  for (const sel of [...spec.exact, ...spec.fallback]) {
    const loc = page.locator(sel).first();
    if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
      return loc;
    }
  }
  return null;
}

/** Like resolve, but throws a message that names the failing field. */
export async function require_(page, key) {
  const loc = await resolve(page, key);
  if (!loc) {
    throw new Error(
      `Could not find "${key}" on the page. The EMS form template likely changed — ` +
        `run \`npm run discover\` to dump the current form controls and update src/selectors.js.`
    );
  }
  return loc;
}
