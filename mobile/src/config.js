// Izvori voznog reda, redom kojim se pokušavaju.
// Aplikacija uzima prvi ispravan paket koji ima polaske za danas i nije stariji od onog koji već ima.
export const IZVORI_VOZNOG_REDA = [
  { naziv: "ZET", url: "https://zet.hr/gtfs-scheduled/latest", pokusaja: 2 },
  // Zrcalo s zadnjim ispravnim voznim redom (puni ga mirror/zet_mirror.py na NUC-u).
  // Upišite adresu svog GitHub repozitorija, npr.:
  // "https://raw.githubusercontent.com/KORISNIK/zet-gtfs/main/gtfs.zip"
  { naziv: "zrcalo", url: "https://raw.githubusercontent.com/turbinica/zet-gtfs/main/gtfs.zip", pokusaja: 1 },
];

export const RT_URL = "https://zet.hr/gtfs-rt-protobuf";

// Ključ za CARTO podloge karte (besplatan, carto.com/basemaps/apikey, bez računa).
// Bez ključa karta koristi standardni OpenStreetMap s filtrima za noćni i "game" izgled.
export const CARTO_KLJUC = "cb1_5sp7_1_3cc78c1983411d9c59477182";
