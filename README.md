# Promet uživo

Praćenje zagrebačkih tramvaja i autobusa uživo, s podacima iz ZET-ovih otvorenih izvora (GTFS i GTFS-Realtime).

| Mapa | Sadržaj |
|---|---|
| `mobile/` | Android aplikacija (Capacitor). Radi bez poslužitelja jer vozni red i podatke uživo dohvaća izravno. Vidi `mobile/README.md`. |
| `app/`, `static/` | Web poslužitelj (FastAPI) s kartom, info-zaslonom za stanice i unosom obavijesti. Pokreće se s `run.bat` ili `run.sh`. |
| `mirror/` | Zrcalo zadnjeg ispravnog voznog reda u [turbinica/zet-gtfs](https://github.com/turbinica/zet-gtfs), za slučaj da ZET objavi neispravan paket. |

**APK:** kartica *Releases* → „APK (zadnja izrada)”. Gradi se automatski pri svakoj promjeni u `mobile/`.

Podaci: Public dataset by ZET provided under Open license. Ovo nije službena aplikacija ZET-a.
