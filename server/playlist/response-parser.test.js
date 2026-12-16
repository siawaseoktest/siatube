import test from "node:test";
import assert from "node:assert/strict";
import { getInitialPlaylistEntries, getContinuationPlaylistEntries, getTokenFromPlaylistEntries } from "./response-parser.js";

test("playlist continuation view models work on initial and subsequent pages", () => {
  const contents = [{ continuationItemViewModel: { continuationCommand: {
    innertubeCommand: { continuationCommand: { token: "page+/=" } },
  } } }];
  const content = { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents } }] } };
  const initial = { contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { content } }] } } };
  const more = { onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: contents } }] };
  assert.equal(getTokenFromPlaylistEntries(getInitialPlaylistEntries(initial)), "page+/=");
  assert.equal(getTokenFromPlaylistEntries(getContinuationPlaylistEntries(more)), "page+/=");
  assert.equal(getTokenFromPlaylistEntries([]), "");
});
