// File-manager style filter for the post index: narrows rows by the
// precomputed data-search text (title + description + tags, lowercased
// server-side). Pure DOM toggling; no state beyond the input value.

const initPostFilter = (): void => {
  const input = document.getElementById("post-filter");
  const empty = document.getElementById("filter-empty");
  if (!(input instanceof HTMLInputElement)) return;

  const rows = Array.from(
    document.querySelectorAll<HTMLElement>("[data-search]"),
  );

  input.addEventListener("input", () => {
    const query = input.value.trim().toLowerCase();
    let visible = 0;
    for (const row of rows) {
      const matches =
        query === "" || (row.dataset.search ?? "").includes(query);
      row.hidden = !matches;
      if (matches) visible += 1;
    }
    if (empty instanceof HTMLElement) empty.hidden = visible !== 0;
  });
};

initPostFilter();
