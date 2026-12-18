---
"@usestrider/browser": minor
---

Implicit roles follow HTML-AAM more closely, for `getByRole`, `toHaveRole`, and snapshots alike:

- An `svg` has the `img` role; a `file` input is a `button`, and `date`, `time`, `datetime-local`, `month`, and `week`
  inputs are a `textbox`.
- An input with a `list` attribute is a `combobox` only when the id names a `datalist`.
- A `header` or `footer` is `generic`, not `banner` or `contentinfo`, inside an element with an explicit `article`,
  `complementary`, `main`, `navigation`, or `region` role, and keeps its landmark inside a sectioning element given
  another role, such as `<article role="none">`.
- A `th` with `scope="colgroup"` is a `columnheader` and with `scope="rowgroup"` a `rowheader`. Without `scope`, a `th`
  beside a non-empty `td` in its row is a `rowheader`, and a `th` alone in a table of one row has no role.
- An `img` with `alt=""` stays an `img` when it is focusable or has a global ARIA attribute, an empty `aria-label`
  included, as well as when it has a `title`.
- A `form` or `section` is a `form` or `region` landmark only when `aria-label` or `aria-labelledby` names it, no
  longer from `title` alone.

Some role queries, role expectations, and snapshots now match fewer elements, or report other roles. To migrate:

- A `form` or `section` meant as a landmark that has only a `title`: name it with `aria-label` or `aria-labelledby`,
  or query it another way.
- `getByRole("combobox")` on an input whose `list` names no `datalist`: fix the `list` reference, or query
  `textbox` or `searchbox`.
- `getByRole("banner")` or `getByRole("contentinfo")` on a `header` or `footer` inside an explicit `main`,
  `navigation`, `region`, `article`, or `complementary` role: query `generic`, or the landmark around it.
- `getByRole("columnheader")` on a `th` without `scope` beside a non-empty `td` in its row: query `rowheader`.
- `getByRole("columnheader")` on a `th` alone in a table of one row, which now has no role: use another locator, or
  set `scope="col"` if it heads a column.
- Update snapshot expectations to the new roles.
