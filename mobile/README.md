# Promet uživo — Android aplikacija

Zagrebački tramvaji i autobusi uživo na mobitelu. Aplikacija **ne treba poslužitelj**: ZET-ov vozni red i podatke uživo dohvaća izravno s mobitela i sve izračunava na njemu.

- Karta s vozilima uživo. Tramvaji su okrugli znakovi, autobusi zaobljeni kvadrati. Isprekidan rub znači prikaz prema voznom redu.
- Tražilica stanica i linija, stanice u blizini i omiljene stanice (zvjezdica).
- Dolasci na stanicu s kašnjenjem. Dodir na polazak prikazuje cijelu vožnju.
- Puni prikaz polazaka, u stilu info-zaslona.
- Poteškoće: ZET-ove obavijesti i automatski otkriveni zastoji, kašnjenja i otkazani polasci.
- Tipka Natrag na Androidu radi kako se očekuje.

## Kako radi

| | |
|---|---|
| Vozni red | `https://zet.hr/gtfs-scheduled/latest`. Preuzima se jednom dnevno (oko 10 MB) i sprema na mobitel. Ako nema interneta, koristi se zadnja spremljena kopija. |
| Podaci uživo | `https://zet.hr/gtfs-rt-protobuf`, svakih 20 sekundi dok je aplikacija otvorena. |
| Prvo pokretanje | Oko 5–10 s (preuzimanje i obrada voznog reda). Sljedeća pokretanja traju oko 1 s. |
| Karta | OpenStreetMap |

Mobitel pristupa ZET-u izravno, preko nativnog HTTP-a (CapacitorHttp), pa ograničenja preglednika (CORS) ne smetaju.

## Izrada APK-a

### 1. način: Android Studio na Windowsu

Potrebno je instalirati:
- [Node.js](https://nodejs.org) (LTS)
- [Android Studio](https://developer.android.com/studio). Pri prvom pokretanju instalira Android SDK.

U PowerShellu:

```powershell
cd C:\Projects\tramvaj-uzivo\mobile
npm install
npm run android
```

Naredba izgradi web-dio, prenese ga u Android projekt i otvori Android Studio. Pričekaj da se završi „Gradle sync”, a zatim odaberi:

**Build → Build App Bundle(s) / APK(s) → Build APK(s)**

Gotov APK nalazi se u `mobile\android\app\build\outputs\apk\debug\app-debug.apk`.

Instalacija na mobitel ide na jedan od dva načina:
- kopiraj `app-debug.apk` na mobitel i otvori ga (dopusti instalaciju iz nepoznatih izvora), ili
- spoji mobitel USB-om s uključenim „USB debugging” i u Android Studiju pritisni ▶ (Run).

### 2. način: GitHub Actions (bez Android Studija)

Premjesti datoteku `mobile\android-apk.yml` u `tramvaj-uzivo\.github\workflows\android-apk.yml` (mapu `.github\workflows` napravi ako ne postoji) i stavi projekt u GitHub repozitorij. GitHub će zatim izgraditi APK pri svakoj promjeni u mapi `mobile/`. APK se preuzima na kartici **Actions** → zadnja izrada → **Artifacts → promet-uzivo-apk**.

## Razvoj u pregledniku

```powershell
npm run dev
```

Zatim otvori `http://localhost:8200` i u alatima preglednika (F12) uključi prikaz mobitela. Preglednik ne smije izravno pristupiti ZET-u (CORS), pa se u ovom načinu koristi `..\data\gtfs.zip` iz poslužiteljskog projekta. Podaci uživo mogu se isprobati datotekom `dev\rt.pb`.

## Nakon promjene koda

```powershell
npm run build
npx cap sync android
```

Zatim u Android Studiju ponovno izgradi APK.

## Struktura

```
src/
  main.js            sučelje (karta, ploča, pogledi)
  engine/
    worker.js        Web Worker — sav teški posao izvan sučelja, predmemorija u IndexedDB
    gtfs.js          čitanje ZET-ova GTFS paketa na mobitelu
    engine.js        položaji vozila, dolasci, poteškoće (isto kao u poslužiteljskoj inačici)
    rt.js            dekodiranje GTFS-Realtime (protobuf)
    time.js          vrijeme po Zagrebu
  index.html, style.css, fonts/
android/             Android projekt (Capacitor)
build.mjs            izrada web-dijela u www/
```

## Napomene

- Ovo je debug APK, potpisan razvojnim ključem. To je dovoljno za vlastiti mobitel. Za objavu na Google Playu potreban je potpisani release build.
- Podaci: „Public dataset by ZET provided under Open license”. Aplikacija nije službena aplikacija ZET-a.
