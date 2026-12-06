# Automatic deploys (one-time server setup)

After this, every merge to `main` goes live on its own: GitHub Actions runs the tests, then logs in
to scran-prod with a key that can **only** run `/opt/scran-epos/deploy.sh`, and fails loudly if the
till isn't serving the new code. Cron stays as a backup.

On the server, as root:

```sh
cd /opt/scran-epos && git pull --ff-only        # gets this deploy.sh
ssh-keygen -t ed25519 -N "" -f /root/.ssh/gha-scran-epos -C gha-scran-epos
# Pin the key to deploy.sh: no shell, no forwarding
echo "command=\"/opt/scran-epos/deploy.sh\",restrict $(cat /root/.ssh/gha-scran-epos.pub)" >> /root/.ssh/authorized_keys
# Cron backup: replace the old auto-update line with
#   10,25,40,55 * * * * /opt/scran-epos/deploy.sh >> /var/log/scran-epos-autodeploy.log 2>&1
crontab -e
./deploy.sh                                       # deploy now, check it says ✓ Deployed
```

Then on a machine with `gh` signed in (never paste the private key into chat or a commit):

```sh
ssh root@<server> cat /root/.ssh/gha-scran-epos | gh secret set DEPLOY_SSH_KEY -R nickadamstewart-lab/scran-epos
gh secret set DEPLOY_HOST -R nickadamstewart-lab/scran-epos -b <server IP>
ssh-keyscan -t ed25519 <server IP> | gh secret set DEPLOY_KNOWN_HOSTS -R nickadamstewart-lab/scran-epos
ssh root@<server> rm /root/.ssh/gha-scran-epos   # the server only needs the public half
```

Run the **Deploy** workflow once from the Actions tab to check it goes green.
