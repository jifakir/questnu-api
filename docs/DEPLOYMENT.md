# QuestNU deployment: GitHub Actions to the VM

GitHub builds and tests everything. The VM only unpacks the finished files and restarts.

- **API** (`questnu-api`): a push to `main` builds, tests, copies the release to the VM, reloads PM2.
- **Admin** (`questnu-admin`): a push to `main` builds the static site and swaps it into the folder Nginx serves.
- **App**: uploaded to Play by hand.

Placeholders used below (keep the real values only in GitHub settings and on the VM):

| Placeholder | Meaning |
|---|---|
| `<deploy-user>` | the VM user GitHub logs in as |
| `<api-dir>` | the folder the API runs from on the VM |
| `<admin-dir>` | the folder the web server serves the admin from |
| `<vm-ip>` | the VM external IP |

The PM2 app name is `api`.

This repo is public: never put the IP, keys, `.env` values or passwords in this file.


---

## Part A: one-time setup on the VM

SSH into the VM for all of Part A.

### A1. Check Node and the processor

```bash
node -v
uname -m
```

- `node -v` should be v22 or v24 (GitHub builds with Node 24).
- `uname -m` must be `x86_64`. If it says `aarch64`, stop and ask: the build runner must change.

### A2. Start Redis (handwritten exam processing needs it)

```bash
sudo systemctl status redis-server
```

If it is inactive:

```bash
sudo systemctl enable --now redis-server
```

If the unit is not found:

```bash
sudo apt update && sudo apt install -y redis-server && sudo systemctl enable --now redis-server
```

Check: `redis-cli ping` answers `PONG`.

### A3. Let the deploy user write the API folder

```bash
sudo chown -R <deploy-user>:<deploy-user> <api-dir>
ls -la <api-dir>/.env
```

The `.env` must exist there. The deploy never touches `.env` or `uploads/`.

Note the port the API uses (needed for the health check):

```bash
grep '^PORT' <api-dir>/.env
```

### A4. Find the admin folder

```bash
grep -R "root " /etc/nginx/sites-enabled/
```

Note the `root` path of the admin site, for example `<admin-dir>`.
The deploy swaps that folder with a new one, so the deploy user needs to own it and its parent:

```bash
sudo chown -R <deploy-user>:<deploy-user> <admin-dir>
sudo chown <deploy-user>:<deploy-user> "$(dirname <admin-dir>)"
```

(The second command gives the deploy user the parent folder, so the deploy can swap the admin folder.)

### A5. Make PM2 start the built file directly

Today PM2 runs a bash command. The deploy needs it to run `dist/src/main.js` straight away, with no build on the VM.
This causes a short restart of the API.

```bash
cd <api-dir>
ls dist/src/main.js
```

**If that file exists**, switch now:

```bash
pm2 delete api
pm2 start dist/src/main.js --name api --cwd <api-dir>
pm2 save
pm2 logs api --lines 30
```

**If it does not exist**, run only `pm2 delete api` right before the first deploy (Part C); the workflow starts it again with the right file.

The API reads `.env` from its folder by itself, so no extra flags are needed.

### A6. Start PM2 after a reboot (once)

```bash
pm2 startup
```

It prints one `sudo ...` command: copy and run it. Then:

```bash
pm2 save
```

### A7. Create the deploy key

Still on the VM:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/github_deploy -N "" -C "github-actions-deploy"
cat ~/.ssh/github_deploy.pub >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
cat ~/.ssh/github_deploy
```

Copy the whole private key that is printed, from `-----BEGIN OPENSSH PRIVATE KEY-----` to `-----END OPENSSH PRIVATE KEY-----`.
After it is saved in GitHub (Part B), delete it from the VM:

```bash
rm ~/.ssh/github_deploy
```

### A8. Google Cloud checks

On Google Compute Engine, two settings can block GitHub:

- **OS Login**: if it is on, `authorized_keys` is ignored and GitHub gets "Permission denied (publickey)".
  Check in the console: VM instance > Edit > Metadata, key `enable-oslogin`. If it is `TRUE`, either set it to `FALSE` for this VM, or add the public key under Metadata > SSH keys for user `<deploy-user>`.
- **Firewall**: port 22 must accept connections from the internet (the default rule `default-allow-ssh` does this). GitHub runners have changing addresses, so it cannot be limited to one IP. Password login should stay off; key login only.

Note the VM's **external IP** (VM instances list).

---

## Part B: GitHub settings

Do this in **both** repos: `questnu-api` and `questnu-admin`.
Open the repo > Settings > Secrets and variables > Actions.

### B1. Secrets (Secrets tab > New repository secret)

| Secret | Value |
|---|---|
| `VM_HOST` | the VM external IP |
| `VM_USER` | `<deploy-user>` |
| `VM_SSH_KEY` | the private key from A7, all lines |
| `VM_PORT` | only if SSH is not on port 22 |

### B2. Variables (Variables tab > New repository variable)

**questnu-api**

| Variable | Value |
|---|---|
| `API_DIR` | `<api-dir>` |
| `API_PM2_NAME` | `api` |
| `API_HEALTH_URL` | `http://127.0.0.1:<PORT>/api` with the PORT from A3 (optional) |

**questnu-admin**

| Variable | Value |
|---|---|
| `ADMIN_DIR` | the admin folder from A4 |
| `VITE_API_URL` | `https://api.questnu.bd/api` |
| `VITE_SITE_URL` | the public website address |

### B3. Optional: approve each deploy

Settings > Environments > `production` (it appears after the first run, or create it) > Required reviewers > add yourself.
Each deploy then waits for your click before touching the VM.

---

## Part C: first release

1. Commit the workflow files (`.github/workflows/deploy.yml` in each repo).
2. **Admin**: pushing to `main` starts its first deploy straight away. Do Part B first.
3. **API**: open a pull request from `dev` to `main` and merge it. The merge starts the deploy.
4. Watch it: repo > Actions > the running "Deploy API" / "Deploy admin".
5. Both jobs can also be started by hand: Actions > the workflow > Run workflow.

---

## Part D: check it worked

On the VM:

```bash
pm2 ls
pm2 logs api --lines 60
cat <api-dir>/RELEASE
```

- `RELEASE` holds the commit that is live.
- On the first start with the new code, the log should show `App catalog sync: +N subjects` and no `syllabus/ folder not found`.
- In the admin panel, 1st and 2nd year courses should now be listed.

---

## Roll back

**API** (previous build is kept in `.previous`):

```bash
cd <api-dir>
for i in dist node_modules data package.json RELEASE; do rm -rf "$i"; mv ".previous/$i" .; done
pm2 reload api
```

**Admin** (previous build is kept next to it as `<ADMIN_DIR>.previous`):

```bash
mv <admin-dir> <admin-dir>.broken
mv <admin-dir>.previous <admin-dir>
```

Or re-run an older successful deploy from the Actions tab.

---

## Daily flow after setup

1. Work on `dev`, push as often as you like (nothing deploys).
2. When ready to release: pull request `dev` to `main`, merge.
3. GitHub builds, tests and deploys. A failed build or test never reaches the VM.
4. If you change files in the shared `syllabus` folder, run `pnpm sync:syllabus` in `api` and commit before releasing.

## If a deploy fails

| Error in the Actions log | Fix |
|---|---|
| `... is not set` | add the missing secret or variable (Part B) |
| `Permission denied (publickey)` | key not in `authorized_keys`, or OS Login is on (A7, A8) |
| `Connection timed out` | firewall blocks port 22, or wrong `VM_HOST` |
| `Permission denied` on `mv` or `tar` | folder ownership (A3, A4) |
| `pm2 was not found on the VM` | PM2 is installed somewhere unusual: run `which pm2` on the VM and tell Claude |
| `API did not answer` | `pm2 logs api` on the VM, then roll back |
