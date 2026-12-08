# Zrcalo voznog reda (za mobilnu aplikaciju)

ZET povremeno objavi neispravan vozni red, na primjer stariju verziju bez ijednog dana vožnje. Mobilna aplikacija tada vozni red preuzima iz ovog zrcala, a ono uvijek sadrži zadnju ispravnu verziju. Skripta radi na NUC-u jer je u Hrvatskoj i stalno uključen, pa uvijek može pristupiti ZET-u.

## Što skripta radi (svaka 3 sata)

1. Preuzme `https://zet.hr/gtfs-scheduled/latest`. Ako ne uspije, pokuša još dvaput.
2. Provjeri ima li vozni red vožnji za danas i sutra.
3. Ako ima, novi je i nije stariji od objavljenog, objavi `gtfs.zip` i `meta.json` u GitHub repozitorij. U povijesti repozitorija uvijek ostaje samo jedan commit, pa repozitorij ne raste.

## Postavljanje (jednom)

### 1. GitHub repozitorij
Na GitHubu napravi **javni** repozitorij, npr. `zet-gtfs`, s jednom datotekom README.

### 2. Ključ za objavu na NUC-u
```bash
ssh-keygen -t ed25519 -f ~/.ssh/zet_gtfs -N ""
cat ~/.ssh/zet_gtfs.pub
```
Ispisani ključ dodaj na GitHubu: repozitorij → **Settings → Deploy keys → Add deploy key** i označi **Allow write access**.

```bash
cat >> ~/.ssh/config <<'EOF'
Host github-zet
  HostName github.com
  IdentityFile ~/.ssh/zet_gtfs
EOF
git clone git@github-zet:turbinica/zet-gtfs.git ~/zet-gtfs
git -C ~/zet-gtfs config user.name "zet-mirror"
git -C ~/zet-gtfs config user.email "zet-mirror@localhost"
```

### 3. Projekt i paketi na NUC-u
```bash
sudo apt install -y python3-venv git
# kopiraj mapu tramvaj-uzivo na NUC, npr. u /opt/tramvaj-uzivo
cd /opt/tramvaj-uzivo
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python mirror/zet_mirror.py ~/zet-gtfs      # prvo ručno pokretanje
```
Ako ZET baš tada objavljuje neispravan paket, zrcalo prvi put napuni ispravnom kopijom s PC-a:
```bash
.venv/bin/python mirror/zet_mirror.py ~/zet-gtfs --iz-datoteke data/gtfs.zip
```

### 4. Automatsko pokretanje svaka 3 sata
```bash
sudo cp mirror/zet-mirror.service mirror/zet-mirror.timer /etc/systemd/system/
# u zet-mirror.service provjeri User= i putanje
sudo systemctl daemon-reload
sudo systemctl enable --now zet-mirror.timer
journalctl -u zet-mirror -n 20
```

### 5. Adresa zrcala u aplikaciji
U `mobile/src/config.js` upiši:
```js
{ naziv: "zrcalo", url: "https://raw.githubusercontent.com/turbinica/zet-gtfs/main/gtfs.zip", pokusaja: 1 },
```
Zatim ponovno izgradi APK.
