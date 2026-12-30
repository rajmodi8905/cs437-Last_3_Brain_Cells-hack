# Campus server set up by hand, lost, restored and measured, 27 December 2026

The task ([issue 80](https://github.com/rajmodi8905/cs437-Last_3_Brain_Cells-hack/issues/80)): follow the [campus guide](../pilot/campus-hosting.md) as an outsider would, lose the server and restore it, and measure how many students it can serve. The branch `test/campus-setup-and-load` starts from `3c2d479`, the head of PR 79.

**Result:** the server was set up, backed up, updated, lost and restored on a second machine with every original unchanged. The guide needed five corrections. With the example settings, one server served 1,500 devices with the app open behind one address, and 100 first syncs at the same moment. No defect was found in the server's code, which is unchanged.

All accounts and files were made up.

## Machine and versions

| What              | Version                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------- |
| Computer          | Laptop with an Intel Core i7-13650HX (14 cores, 20 threads) and 24 GB of memory, Windows 11 |
| Linux             | Ubuntu 26.04.1 in WSL 2, kernel 6.18.58.1, with 12 GB of the memory and all 20 threads      |
| Docker            | Engine 29.10.2, Compose 5.8.1                                                               |
| nginx and Certbot | 1.28.3 and 4.0.0                                                                            |
| Node              | 24.24.0                                                                                     |

The two servers were separate Ubuntu installations in WSL 2. The backup machine was a third, reached over SSH with an account that is not root.

## Following the guide

| Step                              | Outcome                                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Set it up, steps 1 to 6           | Works after one correction. Certbot and Google sign-in were left out, as the issue asks                       |
| Check it                          | The page and `/api/v1/config` answer, port 4600 is refused at the network address, one backup is listed       |
| Items on the server               | 3 students with 8 files each, sent and read back with the app's own sync client                               |
| Update it, `95d0d41` to `3c2d479` | 49 seconds including the backup; all 24 originals have the same SHA-256                                       |
| Daily copy                        | Both folders arrive with the same SHA-256. With a marker file missing it stops and leaves the good copy alone |
| Lose the server                   | The whole Ubuntu installation was deleted                                                                     |
| Restore it on another server      | `Checked 24 objects; missing: 0`; all 24 originals have the same SHA-256 and the sessions still work          |

### What was wrong in the guide

| Found                                                                                                                     | Correction                                                                |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `install -o 1000 -g 1000` fails on Ubuntu 26.04 with `invalid user: '1000'` when no user has that number                  | `install -d`, then `chown 1000:1000`                                      |
| The daily copy took the app's last backup, which can be a day old, so a day of new items would be missing after a restore | It makes a new backup first                                               |
| `docker compose run` reads the rest of a pasted or scripted list of commands, so the commands after `backup` never ran    | `< /dev/null` in the `backup` function                                    |
| The `backup` function is gone in a new shell and on the second server, where the restore needs it                         | The guide says to enter it again                                          |
| Nothing said how long the first build takes. On a connection of about 100 KB/s it took more than half an hour             | The guide says so, and that an interrupted build goes on where it stopped |

## How many students

One command, `npm run load:campus` (about 25 minutes, not part of CI), starts the release image, PostgreSQL and nginx from `pilot/deploy/campus` and measures them. Every number is in [2026-12-27-campus-load.json](2026-12-27-campus-load.json). The simulated devices ran on the same computer, so the server had less of it than one of its own would, and there was no HTTPS and no real network. A time ends when the answer begins, which for an upload is after the whole file was sent and stored. Processor use is the mean, where 100% is one core; memory is the highest seen.

### Apps that are open

Each device asks for changes every 15 seconds. Each step was measured for 60 seconds, after a 15-second round that does not count.

With the example settings, behind one address. What an address may save up (6,000 requests) was used up before each step, so that a short step cannot live on it:

| Devices | Requests a second | Median | p99  | Refused     | Failed | App        | PostgreSQL |
| ------- | ----------------- | ------ | ---- | ----------- | ------ | ---------- | ---------- |
| 250     | 17                | 5 ms   | 9 ms | 0           | 0      | 4%, 80 MB  | 3%, 43 MB  |
| 500     | 33                | 4 ms   | 8 ms | 0           | 0      | 7%, 85 MB  | 6%, 47 MB  |
| 1,000   | 67                | 4 ms   | 8 ms | 0           | 0      | 11%, 85 MB | 10%, 59 MB |
| 1,500   | 100               | 3 ms   | 6 ms | 0           | 0      | 12%, 86 MB | 12%, 50 MB |
| 1,750   | 117               | 3 ms   | 5 ms | 953 (13.6%) | 0      | 12%, 86 MB | 11%, 48 MB |

With `PILOT_REQUESTS_PER_SECOND` at 100,000, so that only the machine sets the limit:

| Devices | Requests a second | Median | p99      | Refused | Failed         | App         | PostgreSQL |
| ------- | ----------------- | ------ | -------- | ------- | -------------- | ----------- | ---------- |
| 1,000   | 67                | 3 ms   | 7 ms     | 0       | 0              | 10%, 74 MB  | 10%, 62 MB |
| 2,000   | 133               | 3 ms   | 5 ms     | 0       | 0              | 15%, 80 MB  | 14%, 68 MB |
| 4,000   | 267               | 2 ms   | 3 ms     | 0       | 0              | 16%, 82 MB  | 18%, 68 MB |
| 6,000   | 400               | 2 ms   | 3 ms     | 0       | 0              | 24%, 82 MB  | 26%, 69 MB |
| 8,000   | 533               | 2 ms   | 3 ms     | 0       | 0              | 28%, 85 MB  | 32%, 70 MB |
| 12,000  | 800               | 2 ms   | 3 ms     | 0       | 0              | 39%, 85 MB  | 47%, 71 MB |
| 16,000  | 1,067             | 1 ms   | 62 ms    | 0       | 0              | 44%, 87 MB  | 56%, 71 MB |
| 24,000  | 1,600             | 2 ms   | 2,448 ms | 0       | 35,040 (36.5%) | 43%, 165 MB | 60%, 76 MB |

The limit lies between 16,000 and 24,000 devices on this computer. What gives way there was not looked into; it can be the server, nginx or the test itself, which shared the computer.

The default of 100 requests a second for an address stays. It fits 1,500 devices, well above what the pilot expects, and it also holds back one address that sends far too much. The guide says how to raise it.

### First syncs

Every student sent 20 files of 2 MB with their search indexes, all starting at the same moment behind one address with the example settings. Then a second device of each opened every file.

| Students | Files | All sent after | Median   | p99      | App, mean and highest | App memory | PostgreSQL | Files on disk | Second devices done after |
| -------- | ----- | -------------- | -------- | -------- | --------------------- | ---------- | ---------- | ------------- | ------------------------- |
| 30       | 600   | 24 s           | 247 ms   | 705 ms   | 71%, 139%             | 176 MB     | 24%, 62 MB | 1.4 GB        | 6 s                       |
| 60       | 1,200 | 56 s           | 647 ms   | 1,212 ms | 56%, 131%             | 200 MB     | 21%, 69 MB | 2.8 GB        | 11 s                      |
| 100      | 2,000 | 122 s          | 1,500 ms | 2,487 ms | 42%, 62%              | 268 MB     | 16%, 75 MB | 4.7 GB        | 18 s                      |

Nothing was refused, failed or lost: every file was found on the second device with its search index and the right SHA-256, and `backup verify` reported `missing: 0`. From 60 students more than 1 in 100 requests take over a second, which only makes a sync in the background longer.

### A backup and a restart during first syncs

With 60 students, `backup now` ran and the containers were restarted when a quarter of the files had arrived:

| Since the start of the backup | Event                    | Files sent |
| ----------------------------- | ------------------------ | ---------- |
| 2.0 s                         | Backup finished          | 350        |
| 3.7 s                         | Containers restarted     | 353        |
| 8.7 s                         | The server answers again | 353        |

120 requests failed during the restart. The devices sent them again by themselves, all 1,200 files had arrived after 93 seconds, and none was lost.

### Repeated on a second computer

The same evening, on an Apple M4 with 10 cores and 16 GB of memory, of which Docker Desktop had 7 GB (macOS 27.2.1, Docker 29.8.0, Node 26.11.1):

| Case                                                  | Result                                                                          |
| ----------------------------------------------------- | ------------------------------------------------------------------------------- |
| 1,500 open apps, example settings                     | p99 at most 5 ms, nothing refused or failed                                     |
| The same, with nginx as Ubuntu sets it up on one core | The same                                                                        |
| First syncs of 30 students                            | All 600 files sent after 10 s, nothing refused, failed or lost                  |
| The same, with a backup and a restart in between      | All files sent after 22 s, 30 requests failed and were sent again, nothing lost |

Ubuntu's nginx allows 768 connections for each processor core, and an open app keeps its connection. On one core nginx closed idle connections to make room, and the apps connected again.

At first the load test counted an error such as `401` as an answer. Now every error counts as failed, except a refusal, which has its own column. The repeat was measured this way. In a run before the change, every answer to an open app there was a `200`.

### Memory to build a new version

The guide's update builds the new version while the old one runs, so both must fit in memory. Measured on 30 December on the same Mac, outside Docker, as the highest total of all processes of a step:

| Step of the build          | Highest memory |
| -------------------------- | -------------- |
| `npm ci`                   | 1.3 GB         |
| Type check                 | 0.8 GB         |
| The app                    | 1.0 GB         |
| The server                 | 0.2 GB         |
| The engine page of the bot | 0.7 GB         |

On Linux, in a container with 1.5 GB of memory, no swap and two processor cores, every step passed. The guide used to give only the 1.3 GB that the two containers may use.

On an Intel or AMD server, `npm ci` also downloaded 236 MB for NVIDIA graphics cards, which AnyRecall never uses. That download failed once in GitHub's checks and would have stopped a server's build in the same way. Since 30 December the image and the checks leave it out.

## What failed on the way

- **The first full load run was thrown away.** All four first-sync cases stopped after 30 minutes with "The sync did not finish." Docker had stopped the app at its limit of 768 MB. The cause was the test: it kept the server's folders in `/tmp`, which Ubuntu 26.04 holds in memory, and Docker counts that memory as the app's. The load test now keeps them on the disk, next to its results. The guide uses `/srv`, so a server set up with it is not affected, but `HOST_DATA_DIR` must never lead to a folder in memory.
- **`npm run test:pilot` on Windows:** 3 tests of the folder store and static files fail there (940 passed). They pass on Linux, which is what the server runs on.

## Checks

On Ubuntu with Node 24.24.0, on the final code:

| Command                                    | Result                           |
| ------------------------------------------ | -------------------------------- |
| `npm run check` and `npm run format:check` | Passed                           |
| `npm run test:pilot`                       | 947 passed, 0 failed, 78 skipped |
| `npm run test:pilot:campus`                | 9 passed                         |
| `npm run load:campus`                      | 6 passed                         |

`npm run test:pilot` ran in two halves (`--shard`). The first try of `npm run test:pilot:campus` ran no tests: building the image over the slow connection took longer than the 20 minutes its setup may take. It passed once the image had been built separately. The load test used an image built before `package.json` got the `load:campus` command; the server's code in it is the same.

## Not covered

- HTTPS, Certbot and a real Google sign-in, which need a real server and domain. The limit on sign-ins was not measured either.
- Restoring on the same server by hand. The automated campus test restores on a second one.
- Port 4600 from another computer. It was tried from the same machine through its network address.
- A real network between devices and server, more than 100 first syncs at once, and load that lasts for hours.
