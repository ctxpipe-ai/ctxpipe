Backport of the upload timeout change to `19-3-stable`. The staging upload jobs that push packages to Pulp on dev.gitlab.org time out at 60 minutes. Many jobs upload to the same Pulp repository at the same time, for example when several GitLab versions are built together. Each upload then waits for a repository lock, so one job can take more than 60 minutes. Increase the timeout of `.staging_upload_template` and `.production_release_template` to 120 minutes. `master` and `19-5-stable` already use 120 minutes.

dat.tang.gitlab: This is a backport of the same change that is already on `master` and `19-5-stable`. So it is safe.

rmarshall: Approved. Just a time change.

Why did the upload timeout keep having to grow, what earlier changes led to this 120-minute bump, and what is still open to stop the uploads from taking so long?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
