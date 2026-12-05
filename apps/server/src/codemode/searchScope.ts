import { type ContentSearchScope, wildcardDirectory } from "../workspace/contentSearchScope.ts";

/** What a grep over `target` hands the content search so the match cap applies inside it. */
export const grepScopeFor = (
  target: { readonly directory: string; readonly isFile: boolean },
  /** Output of `normalizeGlob`, relative to the scope folder, or undefined. */
  fileGlob: string | undefined,
): ContentSearchScope | undefined => {
  if (target.isFile) {
    // One file: its folder narrows the search and its name is the only glob that matters. A name
    // the index would split or read as syntax is wildcarded, so even a root-level file with a
    // space in it is searched on its own and not behind the workspace's first hits.
    const slash = target.directory.lastIndexOf("/");
    const folder = slash === -1 ? undefined : target.directory.slice(0, slash);
    return {
      ...(folder === undefined ? {} : { directory: folder }),
      glob: `**/${wildcardDirectory(target.directory.slice(slash + 1))}`,
    };
  }
  const directory = target.directory === "." ? undefined : target.directory;
  return directory === undefined && fileGlob === undefined
    ? undefined
    : {
        ...(directory === undefined ? {} : { directory }),
        ...(fileGlob === undefined ? {} : { glob: fileGlob }),
      };
};

/** The fff query for a glob under `directory` ("." is the root), with whitespace and non-ASCII wildcarded. */
export const globQueryFor = (directory: string, pattern: string): string =>
  `${directory === "." ? "" : `${wildcardDirectory(directory)}/`}${pattern.replace(/[^\x21-\x7E]+/g, "*")}`;
