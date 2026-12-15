# The trophies-dev branch

`trophies-dev` is a dev-only integration branch. Never merge it into `main`.

dev.manifold.markets (Vercel project "dev") deploys it. It's built from:

- main, as of the last time main was merged in;
- #4385 `trophies-prizes`;
- #4437 `trophies-howto`;
- #4486 `trophies-membership-extend`;
- dev-only commits, such as `backend/scripts/dev-trophies-reset.ts` and this note.

## Vercel skips builds with no change in the last commit

The dev project's Ignored Build Step is `git diff HEAD^ HEAD --quiet`. It only compares the newest commit with its first parent, and a redeploy runs the same check.

So if you push several merges at once and the last one adds nothing new, the build is cancelled ("Canceled by Ignored Build Step"). Redeploying from Vercel is cancelled too.

To avoid it, merge the branches into each other first so that the final merge into trophies-dev carries the change. Or follow up with a commit that changes a file.

## Order of deploys

The dev API and dev scheduler deploy from this branch by hand. Merging main brings API changes, so deploy the dev API before (or together with) the website. Otherwise the dev site runs ahead of its API.
