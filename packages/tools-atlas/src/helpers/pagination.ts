const MAX_PAGE_SIZE = 500;

/** Fetches every page of an Atlas list endpoint, requesting `MAX_PAGE_SIZE` items per page. */
export async function fetchAllPages<T>(
    fetchPage: (query: { itemsPerPage: number; pageNum: number }) => Promise<{ results?: T[]; totalCount?: number }>
): Promise<T[]> {
    const items: T[] = [];
    for (let pageNum = 1; ; pageNum++) {
        const page = await fetchPage({ itemsPerPage: MAX_PAGE_SIZE, pageNum });
        const results = page.results ?? [];
        items.push(...results);
        const done =
            results.length === 0 ||
            (page.totalCount !== undefined ? items.length >= page.totalCount : results.length < MAX_PAGE_SIZE);
        if (done) {
            return items;
        }
    }
}
