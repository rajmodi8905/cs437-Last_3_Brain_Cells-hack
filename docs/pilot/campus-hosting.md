# AnyRecall on a campus server

How to run AnyRecall with Auto-sync on one Linux server, without a cloud account. It is written for whoever looks after the server, such as the team that runs INSIIT's.

**Status, 27 December 2026:** no campus server runs this yet. The guide has been followed by hand on a clean Ubuntu 26.04, including an update, the loss of the server and a restore on a second one ([record](../verification/2026-12-27-campus-server.md)). `npm run test:pilot:campus` sets a server up in Docker behind nginx and checks it end to end. HTTPS and a real Google sign-in can only be checked on the real server, in [step 7](#7-check-it).

## What runs where

```mermaid
flowchart LR
  subgraph Device["Student's device"]
    App["AnyRecall<br/>library, models, search"]
  end
  Google["Google sign-in"]
  subgraph Server["Campus server"]
    Nginx["nginx<br/>HTTPS, port 443"]
    subgraph Compose["Docker Compose"]
      Api["app<br/>127.0.0.1:4600"]
      Database["PostgreSQL<br/>no open port"]
    end
    Files[("files/<br/>originals, search indexes")]
    Rows[("postgres/<br/>accounts, item details")]
    Backups[("backups<br/>of the database, newest 14")]
  end
  App --> Nginx --> Api
  Api --> Files
  Api --> Database --> Rows
  Api --> Backups
  App -.-> Google
  Api -.-> Google

  classDef actor fill:#E0F2FE,stroke:#0369A1,color:#0C4A6E;
  classDef edge fill:#FFEDD5,stroke:#C2410C,color:#7C2D12;
  classDef runtime fill:#DCFCE7,stroke:#15803D,color:#14532D;
  classDef data fill:#FEF9C3,stroke:#A16207,color:#713F12;
  class App,Google actor;
  class Nginx edge;
  class Api,Database runtime;
  class Files,Rows,Backups data;
```

Reading files, the AI models and search all run on students' devices. The server only keeps files and passes them on, so it needs no GPU. Devices download the models from Hugging Face, not from this server.

## What you need

- **A Linux server** with 4 GB of memory and, for 100 students, 50 GB of disk. The two containers may use up to 1.3 GB of memory, and an update builds the new version while they run, which needs [about as much again](../verification/2026-12-27-campus-server.md#memory-to-build-a-new-version). The build takes up to 10 GB of disk, and each student can use up to 200 MB.
- **Docker Engine 28 or later** with its Compose plugin. Older versions let other machines on the same network reach the app's local port and go around nginx ([moby/moby#45610](https://github.com/moby/moby/issues/45610)).
- **nginx and Certbot**, with Certbot's nginx plugin: `sudo apt install nginx certbot python3-certbot-nginx`.
- **A domain name** that points to the server, with ports 80 and 443 open. This guide uses `recall.example.org`.
- **A Google OAuth client** of type "Web application", with this redirect address:

  ```text
  https://recall.example.org/api/v1/auth/google/callback
  ```

  AnyRecall asks Google only for the account's identity and email address, and lets in only `iitgn.ac.in` accounts. If the Google Cloud project belongs to IITGN's organisation, choose the audience **Internal**. Otherwise choose **External** and publish the app, because a project in testing is limited to a list of test users ([Google's guide](https://support.google.com/cloud/answer/15549945)). Do not reuse the Azure pilot's client secret.

- **Someone who answers students.** The app shows their name and email address to everyone who uses Auto-sync.

The commands below are for Ubuntu or Debian.

## Set it up

### 1. Get the code

```sh
sudo git clone https://github.com/rajmodi8905/cs437-Last_3_Brain_Cells-hack.git /opt/anyrecall
cd /opt/anyrecall/pilot/deploy/campus
```

Run every later command in this folder.

### 2. Make the folders

If the data goes on its own disk, mount that at `/srv/anyrecall` first.

```sh
sudo install -d -m 700 /srv/anyrecall /srv/anyrecall/postgres
sudo install -d -m 700 /srv/anyrecall/files /srv/anyrecall-backups
sudo chown 1000:1000 /srv/anyrecall/files /srv/anyrecall-backups
```

The app runs as user 1000. On its first start it puts a file named `.anyrecall-store` in `files` and in the backup folder. If that file is missing later, or the two folders are swapped, the app does not start, so a disk that is not mounted never looks like an empty library.

### 3. Store the two secrets

```sh
sudo install -d -m 700 /etc/anyrecall /etc/anyrecall/secrets
openssl rand -base64 32 | sudo tee /etc/anyrecall/secrets/database_password > /dev/null
sudo nano /etc/anyrecall/secrets/google_client_secret
sudo chmod 444 /etc/anyrecall/secrets/database_password /etc/anyrecall/secrets/google_client_secret
```

Only root can open the folder. Inside it the files are readable because each container runs as its own user, and gets only the secrets it needs.

### 4. Fill in the settings

```sh
sudo install -m 600 campus.env.example .env
sudo nano .env
```

| Setting                  | Value                                                                         |
| ------------------------ | ----------------------------------------------------------------------------- |
| `PILOT_DOMAIN`           | `recall.example.org`, without `https://`                                      |
| `PILOT_GOOGLE_CLIENT_ID` | The OAuth client's ID                                                         |
| `PILOT_OPERATOR_NAME`    | Who runs the server, as students should see it                                |
| `PILOT_OPERATOR_CONTACT` | An email address students can write to                                        |
| `PILOT_ENDS_AT`          | When the service ends, in UTC. Leave it blank if no end is planned            |
| Everything else          | Works as it is. The comments in the file explain the folders, port and limits |

### 5. Set up nginx and HTTPS

```sh
sudo cp nginx.conf.example /etc/nginx/sites-available/anyrecall
sudo nano /etc/nginx/sites-available/anyrecall
```

Set `server_name` to your domain. Change the port in `proxy_pass` too if you changed `HOST_PORT`. Then:

```sh
sudo ln -s /etc/nginx/sites-available/anyrecall /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
sudo certbot --nginx -d recall.example.org
```

Certbot gets the certificate, adds it to the site and redirects `http://` to `https://`. `sudo certbot renew --dry-run` checks that renewal will work.

### 6. Start it

```sh
sudo docker compose up -d --build --wait
```

The first build downloads several hundred megabytes. It takes several minutes, or more than half an hour on a slow connection. If it is interrupted, the same command goes on after the last finished step. The command returns when both containers are healthy, and they start again by themselves after a reboot. If the app does not start, `sudo docker compose logs app` names the setting or folder that is wrong.

If the server is too small to build the image, build it on another computer, from the top folder of the code:

```sh
docker build --platform linux/amd64 -f pilot/deploy/Dockerfile --target runtime -t anyrecall-campus .
docker save -o anyrecall-campus.tar anyrecall-campus
scp anyrecall-campus.tar SERVER:
```

Then load and start it on the server:

```sh
sudo docker load -i ~/anyrecall-campus.tar
sudo docker compose up -d --no-build --wait
```

### 7. Check it

- `curl https://recall.example.org/api/v1/config` answers with `"signIn":"google"` and your name and contact.
- In the app, **Settings → Set up Auto-sync** signs in an IITGN account, and refuses a personal Gmail account.
- A note saved on one device opens on a second one.
- From another computer, `curl http://recall.example.org:4600` fails.
- `backup list`, from the next section, shows one backup.

Then give INSIIT the address, so that its tile and "Save to AnyRecall" buttons appear: see [AnyRecall in the INSIIT app](../integration/insiit/README.md).

## Back it up

The app backs up its database at the first start, then once a day, and right after an update that changes the database. It keeps the newest 14 backups. This shell function runs the backup commands:

```sh
backup() { sudo docker compose run --rm --no-deps app /app/server/backup.mjs "$@" < /dev/null; }
```

Enter it again in every new shell, also on a new server. Without `< /dev/null`, Docker would swallow the commands that you paste or script after it.

| Command                | What it does                                                               |
| ---------------------- | -------------------------------------------------------------------------- |
| `backup list`          | Lists the backups, newest first                                            |
| `backup now`           | Makes one now                                                              |
| `backup verify`        | Checks that every item's original and search index are in the files folder |
| `backup restore <key>` | Fills an empty database from a backup                                      |

These backups hold accounts and item details, not students' files. Copy both folders to another machine every day, as root. Make the folders there once:

```sh
ssh BACKUP_HOST mkdir -p anyrecall/backups anyrecall/files
```

Then copy every day. The app's own backup can be a day old, so this makes a new one first:

```sh
cd /opt/anyrecall/pilot/deploy/campus &&
  docker compose run --rm --no-deps app /app/server/backup.mjs now < /dev/null &&
  test -f /srv/anyrecall-backups/.anyrecall-store &&
  test -f /srv/anyrecall/files/.anyrecall-store &&
  rsync -a --delete /srv/anyrecall-backups/ BACKUP_HOST:anyrecall/backups/ &&
  rsync -a --delete /srv/anyrecall/files/ BACKUP_HOST:anyrecall/files/
```

The two `test` lines stop the copy when a disk is not mounted; otherwise its empty folder would erase the good copy. The backups go first, so that every file they name is still there when the files are copied, unless a student has deleted it.

Whoever runs the other machine can read these copies, except in libraries with end-to-end encryption. If that machine keeps older versions of them, keep those for 14 days at most: the Privacy Policy promises that deleted content is gone from every copy after 28 days.

## Restore it

**On the same server**, when the database is lost or damaged:

```sh
sudo docker compose down
sudo mv /srv/anyrecall/postgres /srv/anyrecall/postgres-old
sudo install -d -m 700 /srv/anyrecall/postgres
sudo docker compose up -d --wait postgres
backup list
backup restore database/2027-01-31T20-30-00Z.jsonl.gz
sudo docker compose up -d --wait
```

`backup restore` prints `Restored` when the database is filled. It then lists any original that is missing, which is normal for items deleted after the backup, and ends with an error code if there are any. Delete `postgres-old` once everything works, because it holds students' data.

An hour after it starts, and then once a day, the app removes files that no item in its database needs any more. If you restored the wrong backup, stop the app before then.

**On another server:**

1. On the old server, run `sudo docker compose stop app`, then `backup now`. If that server is lost, use the copies on the other machine.
2. On the new server, follow steps 1 to 5 above, but leave out the Certbot command.
3. Copy `/srv/anyrecall/files/` and `/srv/anyrecall-backups/` to the new server with `rsync -a` as root, which keeps the owners. If they came through a machine where you are not root, run `sudo chown -R 1000:1000` on both.
4. Run the commands above from `sudo docker compose up -d --wait postgres` on.
5. Point the domain name to the new server, and then run the Certbot command. It works only once the name leads there.

**An earlier snapshot of the whole server** can be put back too. If the snapshot also holds the server's memory, run `sudo docker compose restart` once afterwards. Devices compare their libraries only when they see that the database started again.

**What students notice** after either:

- They stay signed in, unless they signed in after the backup.
- At its next sync each device compares its library with the server. It sends again what it had saved or renamed since the backup, and no one has to do anything.
- Items deleted since the backup are listed again, though they may not open. Students can delete them again.
- An item saved since the backup, or encrypted since then, is lost if the device that saved it is gone. A copy that another device kept offline stays on that device. The lost item's files stay in the folder until the student removes the cloud library.
- A cloud library that a student removed since the backup is listed again, though its files may be gone. If the student had set it up again since, their devices stop and offer to start again, and then list every item twice. Removing the cloud library once more and including it again clears both.

## Update it

```sh
backup now
sudo git -C /opt/anyrecall pull
sudo docker compose up -d --build --wait
```

The app is away for a few seconds. Devices keep their changes and send them when it is back. `sudo docker image prune` removes the images that are no longer used.

A new version can change the database, so going back to the old one takes the backup you just made. Check out the old version and build it, then [restore that backup](#restore-it) on the same server:

```sh
sudo git -C /opt/anyrecall checkout OLD_COMMIT
sudo docker compose build app
```

## Look after it

- **Is it running?** `sudo docker compose ps` shows both containers as healthy.
- **Logs:** `sudo docker compose logs --since 1h app`. They contain no titles, file names or addresses. `Removed … files that no item needs any more` is normal.
- **Disk space:** below 2 GB of free space the app refuses new files. Devices keep them and try again later. Nothing already stored is harmed, and students can still delete items.
- **Security updates** for nginx, Docker and the system are yours. Node and PostgreSQL come with this repository, so update it too.

## How many students it can serve

With the settings in `campus.env.example`, **1,500 devices with the app open** behind one internet address, which is how a campus network often looks from outside. Measured on 27 December 2026 on a laptop (Intel Core i7-13650HX, 20 threads; 12 GB of memory for Linux in WSL 2) that ran the server and the simulated devices together, without HTTPS. [All results](../verification/2026-12-27-campus-server.md).

| Devices with the app open           | Requests a second | Median | 99 of 100 within | Refused or failed |
| ----------------------------------- | ----------------- | ------ | ---------------- | ----------------- |
| 1,500, one address                  | 100               | 3 ms   | 6 ms             | None              |
| 1,750, one address                  | 117               | 3 ms   | 5 ms             | 14% refused       |
| 16,000, limit for an address raised | 1,067             | 1 ms   | 62 ms            | None              |
| 24,000, limit for an address raised | 1,600             | 2 ms   | 2.4 s            | 37% failed        |

An open app makes one request every 15 seconds. So the limit for one address is reached long before the server is busy: at 1,500 devices each container used about an eighth of one processor core. But 1,500 open apps use up the whole limit, and sending a file takes about four more requests. If more than 1,000 devices share an address, set `PILOT_REQUESTS_PER_SECOND` to a tenth of their number, which leaves a third of it for sending files. The default stays at 100 because it also holds back a single address that sends far too much.

The busiest moment is when many students send their library for the first time. Each sent 20 files of 2 MB with their search indexes, and then opened all of them on a second device:

| Students at the same moment | All files sent after | Highest memory of the app |
| --------------------------- | -------------------- | ------------------------- |
| 30                          | 24 seconds           | 176 MB                    |
| 60                          | 56 seconds           | 200 MB                    |
| 100                         | 2 minutes            | 268 MB                    |

Nothing was refused or lost, also when a backup was made and the app restarted halfway. Over a real network, the students' own connections will usually be slower than this.

Disk space usually runs out first: 100 students who fill their space need 20 GB. Sign-ins are limited to 60 a minute for one address; that was not measured, because it needs Google.

To repeat this on a machine with Docker and Node 24, which takes about 25 minutes and 5 GB of disk after the image is built: `npm ci`, then `npm run load:campus`. Do not run it on a server that students use.

## Close it down

1. At least a month before, set `PILOT_ENDS_AT` and run `sudo docker compose up -d --wait`. Settings then shows the date and asks students to export.
2. After that date, run `sudo docker compose down` and remove the nginx site.
3. Delete `/srv/anyrecall`, `/srv/anyrecall-backups`, `/etc/anyrecall` and every copy on other machines, and the OAuth client at Google.

Libraries saved on students' devices are not affected.

## What differs from the Azure pilot

The [Azure pilot](deployment.md) ended on 6 December 2026.

|                       | Azure pilot                                 | Campus server                                        |
| --------------------- | ------------------------------------------- | ---------------------------------------------------- |
| Files                 | Private Azure Blob storage                  | A folder on the server                               |
| Encrypted on the disk | Yes, by Azure                               | Only if you encrypt the disk                         |
| A deleted file        | Recoverable by the operator for 28 days     | Gone at once, except in copies you made              |
| HTTPS                 | Caddy                                       | nginx and Certbot                                    |
| Bots                  | Telegram (WhatsApp was built, never opened) | None                                                 |
| Test                  | Automated tests and checks on the live site | Automated tests in Docker, then step 7 on the server |
