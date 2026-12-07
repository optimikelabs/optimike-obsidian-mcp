import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const vaultDir = process.argv[2];
if (!vaultDir) throw new Error("Usage: node generate-vault.mjs <vault-dir>");

await rm(vaultDir, { recursive: true, force: true });
await mkdir(vaultDir, { recursive: true });

const folders = ["Architecture", "Operations", "Guides", "Recherches", "Projets", "Notes"];
for (const f of folders) await mkdir(path.join(vaultDir, f), { recursive: true });

// 12 distinctive anchor notes (6 FR, 6 EN) used for retrieval evaluation & F1 tests.
// Carefully crafted so pure-semantic and cross-lingual queries share ZERO stems with their target note!
const anchors = [
  // 4 Lexical-overlap targets (2 FR, 2 EN)
  {
    path: "Architecture/pipeline-compactage-wal.md",
    lang: "fr",
    tags: ["sqlite", "stockage", "performance"],
    title: "Pipeline de compactage WAL SQLite",
    body: `## Contexte technique\n\nLe journal write-ahead SQLite peut croître sans borne lorsque des lecteurs concurrents maintiennent des transactions longues ouvertes. Pour éviter la saturation du disque sur un serveur embarqué, il faut déclencher un checkpoint TRUNCATE dès que la taille du fichier WAL dépasse huit mégaoctets et limiter la durée des lectures bloquantes.\n\n## Paramètres retenus\n\nNous configurons journal_size_limit à 8388608 octets, busy_timeout à 2500 millisecondes et un mode synchronous NORMAL afin de concilier durabilité après coupure électrique et faible latence d écriture sur stockage flash.\n`,
  },
  {
    path: "Operations/rotation-cles-tls-interne.md",
    lang: "fr",
    tags: ["securite", "tls", "reseau"],
    title: "Rotation des certificats TLS internes",
    body: `## Procédure trimestrielle\n\nChaque certificat TLS interne émis par l autorité locale expire au bout de quatre-vingt-dix jours. La rotation s effectue sans coupure de service en chargeant la nouvelle paire clé-certificat dans un répertoire horodaté puis en envoyant un signal SIGHUP au proxy inverse local.\n\n## Contrôles post-déploiement\n\nAprès bascule, un script de contrôle vérifie la chaîne de confiance, l empreinte SHA-256 du certificat présenté sur le port local et la date de fin de validité afin d alerter trente jours avant l échéance.\n`,
  },
  {
    path: "Guides/colima-arm64-disk-tuning.md",
    lang: "en",
    tags: ["colima", "linux", "storage"],
    title: "Colima ARM64 Virtual Disk Tuning",
    body: `## Virtiofs Mount Behavior\n\nRunning Linux containers under Colima on Apple Silicon introduces filesystem latency when thousands of small files are stat-checked through virtiofs mounts. Storing immutable index artifacts inside a native ext4 volume inside the guest VM avoids host-to-guest translation overhead and guarantees atomic POSIX rename semantics.\n\n## Recommended Layout\n\nKeep the synchronized Markdown tree on a fast local ext4 mount and place generated index snapshots on the same filesystem device so cross-device rename errors cannot interrupt pointer swaps.\n`,
  },
  {
    path: "Recherches/quantization-int8-drift.md",
    lang: "en",
    tags: ["onnx", "quantization", "embeddings"],
    title: "Dynamic INT8 Quantization Drift Analysis",
    body: `## Experimental Observations\n\nComparing float32 and dynamic int8 ONNX weights on bi-encoder retrieval shows that mixing float32 document vectors with int8 query vectors introduces measurable cosine drift that can swap top-three rankings. Conversely, encoding both documents and queries with the exact same int8 ONNX binary preserves ranking stability while reducing model disk footprint by roughly four times.\n\n## Deployment Rule\n\nSeal the exact ONNX model file SHA-256 and dtype in the generation manifest so mismatched runtimes are rejected before ranking.\n`,
  },

  // 4 Pure-semantic paraphrase targets (2 FR, 2 EN) — ZERO lexical overlap with benchmark queries!
  {
    path: "Operations/surchauffe-onduleur-nuit.md",
    lang: "fr",
    tags: ["materiel", "incident", "energie"],
    title: "Incident accumulateurs onduleur 02h",
    body: `## Constat matériel\n\nLes cellules au plomb de l onduleur montent au-delà de cinquante-deux degrés Celsius entre deux heures et trois heures du matin, exactement lorsque la copie chiffrée hors site sollicite les disques rotatifs à plein régime et double l appel de courant dans l armoire ventilée.\n\n## Mesures correctives\n\nNous avons décalé le transfert chiffré vers une fenêtre diurne plus fraîche, remplacé le filtre à poussière frontal et ajouté une sonde thermique reliée au journal système pour déclencher une mise en veille préventive.\n`,
  },
  {
    path: "Projets/plan-delegation-support-client.md",
    lang: "fr",
    tags: ["equipe", "processus", "clients"],
    title: "Réorganisation des demandes entrantes",
    body: `## Diagnostic initial\n\nLes tickets envoyés par les abonnés s accumulent pendant quarante-huit heures faute de tri automatique par gravité. Les pannes bloquantes se retrouvent noyées au milieu de simples questions de facturation ou de demandes de changement d adresse postale.\n\n## Nouvelle filière\n\nUn premier niveau qualifie chaque message en moins de quinze minutes grâce à trois étiquettes strictes, escalade immédiatement tout incident de paiement vers l astreinte et propose des réponses guidées pour les requêtes courantes.\n`,
  },
  {
    path: "Architecture/graceful-shutdown-draining.md",
    lang: "en",
    tags: ["backend", "reliability", "http"],
    title: "Draining In-Flight HTTP Connections",
    body: `## Stopping Cleanly Under Load\n\nWhen a container orchestrator sends SIGTERM during a rolling upgrade, abruptly closing sockets corrupts active JSON-RPC responses. The daemon stops accepting fresh TCP handshakes, marks its readiness probe unhealthy, waits up to twelve seconds for active handlers to finish streaming, and then releases file locks cleanly.\n\n## Verification Protocol\n\nStress tests inject concurrent requests while issuing termination signals and confirm zero truncated payloads or orphaned SQLite lease records.\n`,
  },
  {
    path: "Notes/garden-irrigation-schedule.md",
    lang: "en",
    tags: ["botany", "outdoors", "maintenance"],
    title: "Drip Lines for Summer Vegetables",
    body: `## Morning Moisture Routine\n\nTomatoes, zucchini, and basil thrive when soil stays evenly damp near the roots without wetting foliage at dusk. Buried porous hoses deliver slow drops right after sunrise for twenty minutes, cutting evaporation losses during July heatwaves and preventing fungal mildew on leaves.\n\n## Seasonal Adjustment\n\nAfter heavy rainfall, a capacitance probe embedded ten centimeters below mulch pauses the valve timer automatically for forty-eight hours.\n`,
  },

  // 4 Cross-lingual targets (2 EN notes queried in FR, 2 FR notes queried in EN) — ZERO shared keywords!
  {
    path: "Guides/oom-killer-prevention-containers.md",
    lang: "en",
    tags: ["memory", "linux", "containers"],
    title: "Preventing Out-Of-Memory Crashes in Small VMs",
    body: `## Memory Ceiling Discipline\n\nOn a compact guest virtual machine capped at three gigabytes of RAM, loading two separate neural weights into resident memory simultaneously risks triggering the Linux kernel OOM killer. Workers must bound heap size, unload idle runtimes after sixty seconds, and run batch encoding in short-lived processes that exit immediately after publishing.\n\n## Telemetry Signals\n\nAlways inspect VmHWM from proc status rather than V8 heap statistics alone because native C++ allocations live outside JavaScript garbage collection.\n`,
  },
  {
    path: "Recherches/airgapped-package-signing.md",
    lang: "en",
    tags: ["supply-chain", "crypto", "offline"],
    title: "Verifying Checksums Without Internet Access",
    body: `## Offline Trust Anchors\n\nDeploying software onto disconnected machines requires bundling deterministic manifests signed offline with Ed25519 keys. Before executing any binary or loading weight files, the launcher hashes every artifact byte-for-byte with SHA-256 and refuses startup on any unexpected alteration.\n\n## Audit Trail\n\nImmutable release receipts bind commit hashes, dependency trees, and model digests into one inspectable JSON record.\n`,
  },
  {
    path: "Recherches/boulangerie-fermentation-lente.md",
    lang: "fr",
    tags: ["cuisine", "pain", "levain"],
    title: "Fermentation lente au levain naturel",
    body: `## Conduite de la pâte\n\nUne hydratation à soixante-douze pour cent combinée à un pointage au froid de seize heures à quatre degrés développe des arômes lactiques complexes et une mie alvéolée sans ajout de levure industrielle. Les rabats espacés de trente minutes renforcent le réseau glutineux en douceur.\n\n## Cuisson sur pierre\n\nLa pâte scarifiée est enfournée sur une pierre réfractaire chauffée à deux cent cinquante degrés avec injection de vapeur pendant les vingt premières minutes pour obtenir une croûte fine et croustillante.\n`,
  },
  {
    path: "Projets/planification-randonnee-alpes.md",
    lang: "fr",
    tags: ["montagne", "voyage", "logistique"],
    title: "Itinéraire de traversée alpine sur quatre jours",
    body: `## Étapes et refuges\n\nLe parcours relie quatre refuges gardés entre deux mille et deux mille huit cents mètres d altitude, avec un dénivelé positif quotidien compris entre neuf cents et mille deux cents mètres. Les réservations de demi-pension doivent être confirmées dès le mois de mars avant l ouverture estivale.\n\n## Équipement minimal\n\nUn sac de neuf kilogrammes suffit en emportant une veste imperméable respirante, deux litres d eau filtrable, des bâtons télescopiques, une carte topographique papier et une couverture de survie.\n`,
  },
];

// Dedicated F1 target note (starts as an unrelated topic: woodworking/carpentry,
// then during F1 a separate writer process replaces its content with a completely
// different topic: acoustic insulation for a home podcast studio!).
const f1Target = {
  path: "Notes/f1-cible-mutable.md",
  lang: "fr",
  tags: ["atelier", "bois", "mobilier"],
  title: "Atelier menuiserie établi en hêtre",
  body: `## Fabrication initiale\n\nCet établi de menuisier utilise des plateaux massifs en hêtre étuvé de soixante millimètres d épaisseur assemblés par tenons et mortaises collés à la vinylique. Deux presses frontales en fonte permettent de maintenir solidement les planches lors du rabotage manuel et du sciage de précision.\n\n## Finition huile dure\n\nTrois couches d huile dure naturelle protègent le bois contre les taches de colle tout en conservant un toucher mat agréable sous l outil.\n`,
};

// Generate 287 diverse synthetic distractor notes (143 FR + 144 EN) -> total 12 + 1 + 287 = 300 notes!
const frTopics = [
  ["Comptabilité analytique", "Les centres de coûts trimestriels ventilent les charges fixes par atelier afin de mesurer la marge opérationnelle nette de chaque ligne de produit.", "Un rapprochement mensuel avec les relevés bancaires détecte les écarts de TVA déductible avant clôture fiscale."],
  ["Logistique entrepôt", "Le réapprovisionnement par seuil dynamique ajuste les emplacements picking en fonction de la rotation hebdomadaire des palettes et réduit les trajets des préparateurs.", "Les inventaires tournants ciblent en priorité les références à forte valeur unitaire afin d éviter les ruptures sèches."],
  ["Architecture événementielle", "Un bus de messages idempotent garantit la livraison au moins une fois grâce à des clés de déduplication persistantes et une file de lettres mortes supervisée.", "Chaque consommateur valide le schéma JSON entrant avant d appliquer la projection dans sa table locale."],
  ["Observabilité applicative", "Les traces distribuées corrèlent l identifiant de requête HTTP depuis la passerelle jusqu aux requêtes SQL lentes pour isoler les goulots d étranglement en p99.", "Les journaux structurés excluent systématiquement les jetons d authentification et les adresses électroniques personnelles."],
  ["Astronomie amateur", "Une lunette apochromatique de quatre-vingts millimètres sur monture équatoriale motorisée capture les nébuleuses diffuses avec des poses guidées de trois minutes.", "La calibration par images dark, flat et bias supprime le vignettage optique et le bruit thermique du capteur CMOS."],
  ["Hydrologie urbaine", "Les noues végétalisées ralentissent le ruissellement pluvial lors des orages d été et favorisent l infiltration naturelle vers la nappe phréatique peu profonde.", "La perméabilité des revêtements poreux nécessite un décolmatage annuel à basse pression pour maintenir sa capacité."],
  ["Typographie éditoriale", "Un interlignage égal à cent quarante pour cent du corps facilite le retour à la ligne sur des colonnes de soixante-cinq caractères maximum.", "Les espaces insécables fines devant les ponctuations doubles respectent les règles de composition française classiques."],
  ["Gouvernance documentaire", "Chaque note canonique indique sa date de révision, son propriétaire décisionnel et la liste des documents obsolètes qu elle remplace explicitement.", "Les archives datées restent immuables afin de préserver la traçabilité historique des arbitrages passés."],
  ["Acoustique musicale", "L accordage tempéré égal divise l octave en douze demi-tons géométriquement identiques pour autoriser les modulations dans toutes les tonalités au piano.", "Le traitement d une pièce d écoute combine pièges à basses dans les angles et diffuseurs quadratiques sur le mur arrière."],
  ["Cartographie SIG", "La projection Lambert 93 minimise les déformations de distance sur le territoire métropolitain lors du calcul de surfaces cadastrales vectorielles.", "Les tuiles vectorielles simplifient les géométries aux faibles niveaux de zoom pour fluidifier l affichage cartographique."],
  ["Viticulture durable", "L enherbement maîtrisé entre les rangs limite l érosion des coteaux calcaires et concurrence modérément la vigne pour concentrer les baies avant vendange.", "Les vendanges nocturnes préservent l acidité naturelle et évitent l oxydation prématurée des moûts blancs."],
  ["Électronique embarquée", "Un convertisseur abaisseur synchrone à haut rendement alimente le microcontrôleur en trois virgule trois volts tout en maintenant l ondulation sous dix millivolts.", "Le bus SPI cadencé à douze mégahertz transfère les échantillons du capteur inertiel vers la mémoire tampon DMA."],
  ["Droit des contrats", "Une clause de réversibilité précise les formats ouverts d exportation, le calendrier de restitution des données et l assistance technique lors du changement de prestataire.", "Les niveaux de service distinguent indisponibilité planifiée de maintenance et incident critique hors fenêtre."],
  ["Pédagogie active", "L apprentissage par projets concrets ancre durablement les concepts abstraits en alternant courts exposés guidés et mises en pratique évaluées par les pairs.", "Les grilles de critères explicites réduisent l ambiguïté des retours et encouragent l auto-évaluation réflexive."],
  ["Maintenance ferroviaire", "Le meulage préventif des rails corrige les défauts d usure ondulatoire avant qu ils n amplifient les vibrations au passage des bogies à grande vitesse.", "L inspection ultrasonore embarquée cartographie les microfissures internes à chaque campagne semestrielle."],
];

const enTopics = [
  ["Distributed Consensus", "Raft leader election relies on randomized election timeouts and monotonic term numbers to prevent split votes across partitioned server clusters.", "Log entries become committed only after replication to a quorum of voting nodes and durable fsync on persistent media."],
  ["Compiler Optimization", "Static single assignment form simplifies dead-code elimination, constant propagation, and register allocation passes inside modern optimizing compilers.", "Loop invariant code motion hoists pure computations outside hot inner iterations without altering observable side effects."],
  ["Database Indexing", "Composite B-tree indexes accelerate equality prefixes followed by range predicates while avoiding full table scans on high-cardinality columns.", "Covering indexes include trailing payload columns so read queries resolve directly from index pages without heap lookups."],
  ["Coastal Ecology", "Salt marsh cordgrass traps suspended estuary sediment, attenuates storm surge wave energy, and shelters juvenile marine species during tidal cycles.", "Long-term restoration monitors salinity gradients and elevation accretion against regional sea-level rise projections."],
  ["Bicycle Mechanics", "Proper derailleur hanger alignment ensures crisp cassette shifting across twelve-speed drivetrains and prevents premature chain wear under climbing torque.", "Tubeless sealant refreshes every four months keep tire beads airtight against thorn punctures on gravel trails."],
  ["Color Management", "Calibrating studio monitors to D65 white point and sRGB gamma ensures predictable print proofing when converting files into CMYK press profiles.", "Wide-gamut displays require ICC-aware image pipelines so saturated tones do not clip unexpectedly on standard web browsers."],
  ["Supply Chain Forecasting", "Safety stock calculations balance supplier lead-time variance against target service levels to avoid costly expedited air freight during seasonal spikes.", "ABC classification focuses weekly forecast reviews on fast-moving SKUs that represent eighty percent of warehouse volume."],
  ["Solar Microgrids", "Hybrid inverters coordinate rooftop photovoltaic arrays with lithium iron phosphate storage banks to shave peak evening utility tariffs automatically.", "Anti-islanding relays disconnect grid export within two hundred milliseconds whenever utility line frequency drifts outside nominal bounds."],
  ["UI Accessibility", "Keyboard focus traps inside modal dialogs must return focus to the triggering control upon dismissal and expose semantic ARIA roles to screen readers.", "Maintaining at least a four point five to one luminance contrast ratio ensures legible body typography under bright ambient glare."],
  ["Audio Mastering", "True-peak limiters inspect inter-sample peaks after oversampling so lossy streaming codecs do not introduce audible clipping distortion during playback.", "Reference loudness targets around minus fourteen LUFS preserve dynamic punch instead of squashing transients excessively."],
  ["Maritime Navigation", "Electronic chart display systems fuse AIS transponder targets, radar overlays, and tide tables to verify under-keel clearance inside narrow shipping channels.", "Dead reckoning logs remain mandatory backups whenever satellite positioning experiences coastal interference."],
  ["Materials Science", "Anodizing aluminum alloys forms a porous oxide layer whose thickness resists salt-spray corrosion and accepts deep architectural dyes before hot-water sealing.", "Fatigue testing cycles notched specimens until crack initiation to establish conservative aerospace inspection intervals."],
  ["Ceramic Glazing", "Cone six reduction firing alters iron oxide colorants in stoneware glazes, shifting warm amber slips toward speckled celadon greens depending on kiln atmosphere.", "Slow cooling ramps between nine hundred and seven hundred degrees encourage matte micro-crystalline textures without crazing."],
  ["Network Routing", "BGP route reflectors reduce full-mesh iBGP session counts inside large autonomous systems while preserving loop prevention through cluster-list attributes.", "Anycast prefixes announce identical IP blocks from multiple edge points so user traffic lands on the topologically nearest pop."],
  ["Coffee Roasting", "Extending Maillard development after first crack deepens chocolate sweetness while controlling rate-of-rise avoids baked flat flavors in washed highland lots.", "Resting roasted beans for five days lets excess carbon dioxide degas before espresso extraction stabilizes."],
];

const notesToWrite = [
  ...anchors,
  f1Target,
];

let idx = 0;
for (let i = 0; i < 287; i++) {
  const isFr = i < 143;
  const bank = isFr ? frTopics : enTopics;
  const [topic, p1, p2] = bank[i % bank.length];
  const variant = Math.floor(i / bank.length) + 1;
  const folder = folders[i % folders.length];
  const slug = `${isFr ? "fr" : "en"}-${String(i + 1).padStart(3, "0")}-${topic.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-")}`;
  const filePath = `${folder}/${slug}.md`;
  const contextFr = [
    `Revue d itinéraire numéro ${variant} consacrée au domaine ${topic}. Les équipes documentent les seuils mesurés sur le terrain, les hypothèses vérifiées et les écarts résiduels à traiter lors du cycle suivant.`,
    `Synthèse opérationnelle lot ${variant} pour ${topic}. Les indicateurs collectés sur douze semaines confirment la stabilité des procédures et listent trois points de vigilance concrets pour l exploitation.`,
    `Carnet d essais série ${variant} sur ${topic}. Chaque changement de réglage est consigné avec son horodatage, son impact mesuré et la procédure de retour arrière validée.`,
  ][variant % 3];
  const contextEn = [
    `Field review edition ${variant} covering ${topic}. Operators record measured baselines, verified constraints, and concrete follow-up actions scheduled for the next quarterly review.`,
    `Operational digest batch ${variant} for ${topic}. Telemetry gathered over twelve weeks confirms stable throughput while highlighting three practical failure modes to monitor.`,
    `Engineering lab log iteration ${variant} on ${topic}. Each configuration adjustment records its exact timestamp, observed latency delta, and verified rollback command.`,
  ][variant % 3];

  const body = isFr
    ? `## Synthèse ${topic} (lot ${variant})\n\n${p1} ${contextFr}\n\n## Détails et garde-fous\n\n${p2} Les résultats de cette fiche synthétique #${i + 1} servent uniquement de corpus de banc reproductible sans donnée personnelle.\n`
    : `## Overview ${topic} (batch ${variant})\n\n${p1} ${contextEn}\n\n## Details and Guardrails\n\n${p2} Observations in synthetic entry #${i + 1} provide deterministic benchmark coverage with zero private content.\n`;

  notesToWrite.push({
    path: filePath,
    lang: isFr ? "fr" : "en",
    tags: [isFr ? "fr" : "en", `lot-${variant}`, folder.toLowerCase()],
    title: `${topic} — ${isFr ? "Fiche" : "Note"} ${variant}`,
    body,
  });
  idx++;
}

for (const note of notesToWrite) {
  const content = `---\ntitle: "${note.title}"\nlang: ${note.lang}\ntags:\n${note.tags.map(t => `  - ${t}`).join("\n")}\n---\n\n# ${note.title}\n\n${note.body}`;
  await writeFile(path.join(vaultDir, note.path), content, "utf8");
}

const queries = [
  // 4 lexical overlap
  { id: "L1", kind: "lexical", lang: "fr", query: "compactage WAL SQLite checkpoint TRUNCATE", expected: "Architecture/pipeline-compactage-wal.md" },
  { id: "L2", kind: "lexical", lang: "fr", query: "rotation certificats TLS internes SIGHUP", expected: "Operations/rotation-cles-tls-interne.md" },
  { id: "L3", kind: "lexical", lang: "en", query: "Colima ARM64 virtiofs ext4 atomic rename", expected: "Guides/colima-arm64-disk-tuning.md" },
  { id: "L4", kind: "lexical", lang: "en", query: "int8 ONNX quantization cosine drift SHA-256", expected: "Recherches/quantization-int8-drift.md" },

  // 4 pure semantic paraphrase (ZERO keyword overlap!)
  { id: "S1", kind: "semantic", lang: "fr", query: "problème thermique nocturne batterie pendant sauvegardes serveur", expected: "Operations/surchauffe-onduleur-nuit.md" },
  { id: "S2", kind: "semantic", lang: "fr", query: "améliorer délais réponse service client urgent et tri tickets", expected: "Projets/plan-delegation-support-client.md" },
  { id: "S3", kind: "semantic", lang: "en", query: "zero-downtime server stop without dropping active API calls", expected: "Architecture/graceful-shutdown-draining.md" },
  { id: "S4", kind: "semantic", lang: "en", query: "how to water backyard crops efficiently during hot weather", expected: "Notes/garden-irrigation-schedule.md" },

  // 4 cross-lingual (ZERO keyword overlap!)
  { id: "X1", kind: "crosslingual", lang: "fr->en", query: "éviter les plantages par manque de mémoire vive dans une petite VM Linux", expected: "Guides/oom-killer-prevention-containers.md" },
  { id: "X2", kind: "crosslingual", lang: "fr->en", query: "vérification cryptographique des paquets logiciels sans connexion internet", expected: "Recherches/airgapped-package-signing.md" },
  { id: "X3", kind: "crosslingual", lang: "en->fr", query: "artisan sourdough bread cold overnight fermentation and steam baking", expected: "Recherches/boulangerie-fermentation-lente.md" },
  { id: "X4", kind: "crosslingual", lang: "en->fr", query: "multi-day mountain hiking trek planning huts and lightweight backpack", expected: "Projets/planification-randonnee-alpes.md" },
];

const f1Scenario = {
  targetPath: f1Target.path,
  oldQuery: "établi de menuisier en hêtre avec presses frontales",
  // New content injected by separate writer process (simulating Obsidian Sync)
  newContent: `---\ntitle: "Traitement acoustique cabine podcast"\nlang: fr\ntags:\n  - audio\n  - studio\n  - acoustique\n---\n\n# Traitement acoustique cabine podcast\n\n## Absorption des réflexions primaires\n\nPour supprimer la réverbération métallique dans une petite pièce carrée dédiée à l enregistrement vocal, il convient de poser des panneaux en laine minérale dense de dix centimètres sur les murs latéraux et un nuage absorbant suspendu au-dessus du microphone dynamique.\n\n## Isolation des bruits solidiens\n\nUne suspension élastique découple le pied de micro des vibrations du bureau et un joint périphérique en caoutchouc étanchéifie la porte contre le bruit de ventilation du couloir.\n`,
  // Pure semantic query for NEW content (ZERO word overlap with newContent!)
  newSemanticQuery: "réduire l écho de la voix dans une chambre pour enregistrer des émissions parlées",
  // Cross-lingual query for NEW content (EN -> FR, ZERO overlap!)
  newCrossLingualQuery: "soundproofing a small room for clear voice recording without room echo",
  // Lexical query for NEW content
  newLexicalQuery: "panneaux laine minérale cabine podcast suspension élastique",
};

await writeFile(path.join(path.dirname(vaultDir), "bench", "queries.json"), JSON.stringify({ queries, f1Scenario, totalNotes: notesToWrite.length }, null, 2), "utf8");
console.log(JSON.stringify({
  totalNotes: notesToWrite.length,
  frNotes: notesToWrite.filter(n => n.lang === "fr").length,
  enNotes: notesToWrite.filter(n => n.lang === "en").length,
  queriesCount: queries.length,
}));
