import { z } from 'zod';
import { LLMAdapter } from '../adapters/interfaces.js';
import { TrendToStorySelectionResult } from './trendToStory.js';

export const StoryVoiceArchetypeSchema = z.enum([
  'narrator',
  'male_lead',
  'female_lead',
  'older_mentor',
  'younger_character',
  'antagonist',
]);
export type StoryVoiceArchetype = z.infer<typeof StoryVoiceArchetypeSchema>;

export const StoryCharacterSchema = z.object({
  characterId: z.string().min(2),
  name: z.string().min(2),
  role: z.string().min(2),
  fullAppearanceDescription: z.string().min(10),
  faceAndBodyProportions: z.string().min(2),
  hairstyle: z.string().min(2),
  clothesAndAccessories: z.string().min(2),
  personality: z.string().min(10),
  motivations: z.string().min(10),
  voiceDescription: z.string().min(10),
  voiceArchetype: StoryVoiceArchetypeSchema,
  expressionStates: z.array(z.string()).min(3),
});

export const StoryLocationSchema = z.object({
  locationId: z.string().min(2),
  name: z.string().min(2),
  fullAppearanceDescription: z.string().min(15),
  lightingAndMood: z.string().min(5),
  timeOfDay: z.string().min(3),
});

export const StoryBibleSchema = z.object({
  seriesTitle: z.string().min(3),
  englishTitle: z.string().min(3),
  oneLineConcept: z.string().min(10),
  detailedPremise: z.string().min(30),
  genre: z.string().min(3),
  tone: z.string().min(3),
  targetAudience: z.string().min(5),
  mainMysteryOrConflict: z.string().min(15),
  threeActArc: z.object({
    beginning: z.string().min(15),
    middle: z.string().min(15),
    ending: z.string().min(15),
  }),
  characters: z.array(StoryCharacterSchema).min(2).max(6),
  locations: z.array(StoryLocationSchema).min(1).max(6),
  visualStyleLock: z.object({
    artStyle: z.string().min(10),
    stylePromptPrefix: z.string().min(15),
    negativePrompt: z.string().min(5),
    colourPaletteHexes: z.array(z.string()).min(3).max(8),
    lightingDirection: z.string().min(5),
  }),
  recurringProps: z.array(
    z.object({
      propId: z.string().min(2),
      name: z.string().min(2),
      description: z.string().min(8),
      significance: z.string().min(8),
    })
  ).min(1),
  storyRules: z.array(z.string()).min(3),
  fiveEpisodeMap: z
    .array(
      z.object({
        episodeNumber: z.number().int().min(1).max(10),
        title: z.string().min(3),
        objective: z.string().min(10),
        keyEvents: z.array(z.string()).min(2),
        endingType: z.enum(['cliffhanger', 'resolution']),
        endingSummary: z.string().min(10),
      })
    )
    .min(1),
  originalityReport: z.object({
    isOriginal: z.boolean(),
    inspirationSummary: z.string().min(10),
    antiCopyChecks: z.array(z.string()).min(2),
    copyrightRisk: z.enum(['low', 'medium', 'high']),
  }),
});
export type StoryBible = z.infer<typeof StoryBibleSchema>;

export const ShotTypeSchema = z.enum([
  'wide_establishing',
  'medium',
  'close_up',
  'over_the_shoulder',
  'pov',
  'low_angle',
  'high_angle',
  'reaction',
  'cinematic_reveal',
]);

export const CameraMovementSchema = z.enum([
  'push_in',
  'pull_back',
  'pan_left',
  'pan_right',
  'tilt_up',
  'tilt_down',
  'parallax_drift',
  'tracking',
]);

export const TransitionTypeSchema = z.enum([
  'crossfade',
  'whip_pan',
  'iris_reveal',
  'cut',
  'flash_dissolve',
]);

export const LightingAtmosphereSchema = z.enum([
  'rain',
  'dust_motes',
  'warm_glow',
  'moonlight',
  'neon_flicker',
  'none',
]);

export const MusicCueSchema = z.enum([
  'mystery_tension',
  'emotional_piano',
  'hopeful_rise',
  'suspense_pulse',
  'resolution_warm',
]);

export const SfxCueSchema = z.enum([
  'footsteps',
  'door_creak',
  'rain_ambience',
  'thunder',
  'wind',
  'suspense_riser',
  'whoosh',
  'heartbeat',
]);

export const EpisodeDialogueLineSchema = z.object({
  speakerId: z.string().min(2),
  speakerName: z.string().min(2),
  voiceArchetype: StoryVoiceArchetypeSchema,
  textHindi: z.string().min(3),
  phoneticTextForTts: z.string().min(3),
  emotion: z.string().min(2),
  subtitleText: z.string().min(3),
});

export const EpisodeSceneSchema = z.object({
  sceneId: z.string().min(2),
  sceneIndex: z.number().int().nonnegative(),
  durationTargetSec: z.coerce.number().min(4).max(25),
  locationId: z.string().min(2),
  characterIds: z.array(z.string()),
  shotType: ShotTypeSchema,
  cameraAngle: z.string().min(3),
  cameraMovement: CameraMovementSchema,
  action: z.string().min(5),
  emotion: z.string().min(2),
  backgroundDescription: z.string().min(10),
  foregroundElements: z.string().default(''),
  visualPrompt: z.string().min(15),
  useBangMotionCard: z.boolean().default(false),
  motionCardHeadline: z.string().optional(),
  motionNotes: z.string().min(5),
  transitionType: TransitionTypeSchema,
  lightingAtmosphere: LightingAtmosphereSchema.default('none'),
  musicCue: MusicCueSchema,
  sfxCues: z.array(SfxCueSchema).default([]),
  dialogueLines: z.array(EpisodeDialogueLineSchema).min(1),
});

export const EpisodeScriptPackageSchema = z.object({
  episodeNumber: z.number().int().min(1).max(10),
  title: z.string().min(3),
  englishTitle: z.string().min(3),
  synopsis: z.string().min(15),
  recap: z.string().optional(),
  openingHook: z.string().min(8),
  episodeObjective: z.string().min(10),
  retentionBeats: z.array(z.string()).min(2),
  endingBeat: z.string().min(10),
  endingType: z.enum(['cliffhanger', 'resolution']),
  thumbnailConcept: z.string().min(10),
  youtubeMetadata: z.object({
    title: z.string().min(5).max(100),
    description: z.string().min(20),
    tags: z.array(z.string()).min(3).max(15),
  }),
  scenes: z.array(EpisodeSceneSchema).min(4).max(14),
});

export const FiveEpisodeScriptsResponseSchema = z.object({
  episodes: z.array(EpisodeScriptPackageSchema).min(1),
});

export type EpisodeScriptPackage = z.infer<typeof EpisodeScriptPackageSchema>;
export type EpisodeScene = z.infer<typeof EpisodeSceneSchema>;
export type EpisodeDialogueLine = z.infer<typeof EpisodeDialogueLineSchema>;

/**
 * Computes optimal scene count & per-scene duration from episode target duration (~90s => 8 scenes).
 */
export function computeEpisodeScenePlan(targetDurationSec: number): {
  sceneCount: number;
  avgSceneSec: number;
} {
  const clamped = Math.max(45, Math.min(180, targetDurationSec));
  const sceneCount =
    clamped <= 65
      ? Math.max(6, Math.min(8, Math.round(clamped / 8.5)))
      : Math.max(6, Math.min(12, Math.round(clamped / 11)));
  return {
    sceneCount,
    avgSceneSec: Number((clamped / sceneCount).toFixed(1)),
  };
}

function buildDeterministicMockStoryBible(
  theme: TrendToStorySelectionResult,
  episodesCount: number
): StoryBible {
  const epMap = Array.from({ length: episodesCount }, (_, idx) => {
    const n = idx + 1;
    const isFinal = n === episodesCount;
    return {
      episodeNumber: n,
      title: isFinal
        ? `आखिरी सच — रहस्यमयी बावड़ी (एपिसोड ${n})`
        : `रहस्यमयी बावड़ी — कड़ी ${n}`,
      objective:
        n === 1
          ? 'Aarav discovers the glowing brass key in the stepwell.'
          : isFinal
            ? 'Aarav and Meera unlock the sealed chamber and restore the town water spring.'
            : `Deepen the stepwell mystery and test the bond between Aarav and Meera (Part ${n}).`,
      keyEvents: [
        `Beat 1: Investigation advances in ${n === 1 ? 'Stepwell Courtyard' : 'Clocktower Workshop'}`,
        `Beat 2: Clue connects the brass key to Grandfather Dev's 1984 ledger`,
        isFinal ? 'Beat 3: The final mechanism opens and heals the valley spring' : `Beat 3: Unexpected twist leaves Episode ${n} on a cliffhanger`,
      ],
      endingType: isFinal ? ('resolution' as const) : ('cliffhanger' as const),
      endingSummary: isFinal
        ? 'The ancient aqueduct opens safely, resolving the central mystery completely.'
        : `A hidden lantern ignites beneath the stone floor just before Episode ${n + 1}.`,
    };
  });

  return {
    seriesTitle: 'बावड़ी का आखिरी ताला',
    englishTitle: 'The Last Lock of the Stepwell',
    oneLineConcept:
      'Two young inventors uncover a centuries-old water mechanism hidden beneath a misty Indian hill town.',
    detailedPremise: `Inspired by "${theme.selectedTheme.themeTitle}", 19-year-old clockmaker's apprentice Aarav and acoustics student Meera discover that the abandoned stepwell beneath Chandpur hides a mechanical tide lock built to protect the town during monsoon droughts.`,
    genre: 'Animated Mystery Adventure',
    tone: 'Atmospheric, heartfelt, suspenseful',
    targetAudience: 'Hindi YouTube Shorts viewers aged 14-35 who enjoy serialized animated mysteries',
    mainMysteryOrConflict:
      'Who locked the underground stepwell chamber 40 years ago, and can Aarav and Meera open it before the monsoon flood overwhelms the valley?',
    threeActArc: {
      beginning: 'Aarav finds a numbered brass key inside an old tiffin box and hears an echo from the dry stepwell.',
      middle: 'Meera decodes the acoustic chimes while an unknown watcher tries to seal the clocktower stairs.',
      ending: 'Together they align the three bronze gears, revealing Grandfather Dev built the lock to save the town, and release the floodgate safely.',
    },
    characters: [
      {
        characterId: 'char_narrator',
        name: 'कथावाचक (Narrator)',
        role: 'Series Storyteller',
        fullAppearanceDescription: 'Off-screen warm atmospheric narrator guiding the mystery.',
        faceAndBodyProportions: 'Off-screen voice presence',
        hairstyle: 'N/A',
        clothesAndAccessories: 'N/A',
        personality: 'Observant, empathetic, dramatic timing',
        motivations: 'Keep viewers hooked across every 90-second episode',
        voiceDescription: 'Warm, grounded Hindi storytelling baritone',
        voiceArchetype: 'narrator',
        expressionStates: ['curious', 'tense', 'warm'],
      },
      {
        characterId: 'char_aarav',
        name: 'आरव (Aarav)',
        role: 'Protagonist (Apprentice Clockmaker)',
        fullAppearanceDescription:
          '19-year-old Indian boy, lean athletic build, warm medium-brown skin, expressive dark brown eyes, wearing a mustard-ochre canvas jacket over a cream cotton kurta, dark indigo trousers, leather tool satchel, and brass pocket watch.',
        faceAndBodyProportions: 'Youthful oval face, warm brown skin, 5ft 8in lean proportions',
        hairstyle: 'Thick wavy black hair slightly windswept over forehead',
        clothesAndAccessories: 'Mustard-ochre canvas jacket, cream collar shirt, brown leather cross-body satchel, brass watch on left wrist',
        personality: 'Curious, brave, stubbornly loyal to his grandfather’s legacy',
        motivations: 'Prove his grandfather was a protector, not a runaway',
        voiceDescription: 'Clear earnest young male voice',
        voiceArchetype: 'male_lead',
        expressionStates: ['curious', 'determined', 'shocked', 'relieved'],
      },
      {
        characterId: 'char_meera',
        name: 'मीरा (Meera)',
        role: 'Co-Lead (Acoustics & Map Researcher)',
        fullAppearanceDescription:
          '19-year-old Indian young woman, medium build, warm olive-brown skin, round gold-rimmed glasses, wearing a teal knit shawl over a deep maroon tunic, dark trousers, and carrying a copper tuning fork and field notebook.',
        faceAndBodyProportions: 'Heart-shaped face, round gold glasses, expressive eyebrows, 5ft 5in',
        hairstyle: 'Long dark hair braided neatly over one shoulder with a brass hairpin',
        clothesAndAccessories: 'Teal woven shawl, maroon tunic, dark charcoal pants, copper tuning fork',
        personality: 'Sharp, analytical, calm under pressure',
        motivations: 'Decode the stepwell sound puzzle before demolition begins',
        voiceDescription: 'Crisp, intelligent young female voice',
        voiceArchetype: 'female_lead',
        expressionStates: ['focused', 'amazed', 'worried', 'smiling'],
      },
      {
        characterId: 'char_dev',
        name: 'दादाजी देव (Grandfather Dev / Caretaker)',
        role: 'Elder Mentor / Keeper of the Watchtower',
        fullAppearanceDescription:
          '68-year-old Indian elder, dignified tall posture, silver-grey trimmed beard, gentle deep-set eyes, wearing an ash-grey wool waistcoat over a crisp white khadi kurta and holding a brass storm lantern.',
        faceAndBodyProportions: 'Weathered noble face, silver beard, warm wrinkles, 5ft 10in',
        hairstyle: 'Neatly combed silver-white hair',
        clothesAndAccessories: 'Ash-grey waistcoat, white khadi kurta, brass storm lantern',
        personality: 'Wise, secretive only to protect the town, deeply affectionate',
        motivations: 'Ensure Aarav and Meera are ready to inherit the valley water lock',
        voiceDescription: 'Deep, calm elder mentor voice',
        voiceArchetype: 'older_mentor',
        expressionStates: ['solemn', 'gentle', 'urgent', 'proud'],
      },
    ],
    locations: [
      {
        locationId: 'loc_stepwell',
        name: 'चांदपुर की पुरानी बावड़ी (Chandpur Ancient Stepwell)',
        fullAppearanceDescription:
          'Monumental sandstone Indian stepwell descending into misty turquoise shadows, carved geometric arches, moss-covered stone steps, hanging oil lanterns.',
        lightingAndMood: 'Misty cobalt-blue dusk with warm amber lantern highlights',
        timeOfDay: 'Monsoon twilight',
      },
      {
        locationId: 'loc_workshop',
        name: 'घंटाघर कार्यशाला (Clocktower Workshop)',
        fullAppearanceDescription:
          'Cozy wooden attic workshop packed with brass gears, blueprints, hanging pendulums, rain streaking tall arched windows overlooking the misty hills.',
        lightingAndMood: 'Warm tungsten desk lamp contrasting cool monsoon rain outside',
        timeOfDay: 'Rainy night',
      },
      {
        locationId: 'loc_vault',
        name: 'भूमिगत जल-कक्ष (Subterranean Bronze Vault)',
        fullAppearanceDescription:
          'Circular carved stone chamber beneath the stepwell with three giant interlocking bronze waterwheels and glowing bioluminescent reflections on still water.',
        lightingAndMood: 'Dramatic teal water reflections and golden torchlight',
        timeOfDay: 'Night',
      },
    ],
    visualStyleLock: {
      artStyle: '2D cinematic animated feature film style, Studio Ghibli / Arcane inspired painterly cel-shading, expressive lighting, clean character linework',
      stylePromptPrefix:
        'Cinematic 2D animated film still, painterly cel-shaded anime-inspired art style, crisp clean character linework, rich atmospheric volumetric lighting, vertical 9:16 composition',
      negativePrompt:
        'photorealistic, 3d render plastic skin, blurry, deformed hands, extra limbs, watermark, text overlay, stock photo',
      colourPaletteHexes: ['#0F2942', '#1F6F78', '#F2A93B', '#8C2F39', '#F4EAD5'],
      lightingDirection: 'Rim-lit atmospheric silhouettes with warm amber practical lanterns against deep teal-indigo monsoon shadows',
    },
    recurringProps: [
      {
        propId: 'prop_brass_key',
        name: 'पीतल की नक्काशीदार चाबी (Engraved Brass Key)',
        description: 'Heavy antique brass key shaped like three interlocking waves with number 1984 etched on the bow.',
        significance: 'Unlocks the subterranean floodgate gear assembly.',
      },
    ],
    storyRules: [
      'Aarav always wears his mustard-ochre jacket and leather satchel; Meera always wears round gold glasses and her teal shawl.',
      'The stepwell echoes only respond when struck with the copper tuning fork.',
      'No supernatural magic solves the puzzle—every clue has a grounded mechanical explanation.',
      'Episode 5 must completely resolve who locked the chamber and save Chandpur.',
    ],
    fiveEpisodeMap: epMap,
    originalityReport: {
      isOriginal: true,
      inspirationSummary: theme.whySelected,
      antiCopyChecks: [
        'All characters, town names, and mechanical puzzles are 100% original.',
        'Zero references to existing films, books, anime, or real individuals.',
      ],
      copyrightRisk: 'low',
    },
  };
}

const SHOT_ROTATION: Array<EpisodeScene['shotType']> = [
  'wide_establishing',
  'medium',
  'close_up',
  'over_the_shoulder',
  'low_angle',
  'reaction',
  'pov',
  'cinematic_reveal',
];

const MOVE_ROTATION: Array<EpisodeScene['cameraMovement']> = [
  'push_in',
  'pan_right',
  'tilt_up',
  'parallax_drift',
  'tracking',
  'pull_back',
  'pan_left',
  'tilt_down',
];

function buildDeterministicMockEpisodeScripts(
  bible: StoryBible,
  targetDurationSec: number
): EpisodeScriptPackage[] {
  const { sceneCount, avgSceneSec } = computeEpisodeScenePlan(targetDurationSec);

  return bible.fiveEpisodeMap.map((epOutline, epIdx) => {
    const n = epOutline.episodeNumber;
    const isFirst = n === 1;
    const isLast = n === bible.fiveEpisodeMap.length;

    const scenes: EpisodeScene[] = Array.from({ length: sceneCount }, (_, sIdx) => {
      const shotType = SHOT_ROTATION[(sIdx + epIdx) % SHOT_ROTATION.length]!;
      const cameraMovement = MOVE_ROTATION[(sIdx + epIdx * 2) % MOVE_ROTATION.length]!;
      const loc = bible.locations[(sIdx + epIdx) % bible.locations.length]!;
      const aarav = bible.characters.find((c) => c.characterId === 'char_aarav') ?? bible.characters[0]!;
      const meera = bible.characters.find((c) => c.characterId === 'char_meera') ?? bible.characters[1] ?? aarav;
      const dev = bible.characters.find((c) => c.characterId === 'char_dev') ?? aarav;
      const activeChars = sIdx === 0 ? [aarav.characterId] : sIdx % 3 === 2 ? [aarav.characterId, dev.characterId] : [aarav.characterId, meera.characterId];
      const useBangMotion = sIdx === 0 || sIdx === sceneCount - 1;

      const epHintHindi = `अध्याय ${n}, दृश्य ${sIdx + 1}`;
      const epHintPhonetic = `Adhyaay ${n}, drishya ${sIdx + 1}`;

      const line1Hindi =
        sIdx === 0
          ? isFirst
            ? 'चांदपुर की सूखी बावड़ी के नीचे चालीस साल से एक दरवाज़ा बंद था।'
            : `भाग ${n} की शुरुआत में पुरानी चाबी चमक उठी और सीढ़ियों के नीचे नया रास्ता खुला।`
          : sIdx === sceneCount - 1
            ? isLast
              ? 'तीनों कांस्य चक्र एक साथ घूमे और पूरे शहर का जल-द्वार सुरक्षित खुल गया।'
              : `भाग ${n} के अंत में अंधेरे से पीतल की लालटेन जल उठी—अगला रहस्य भाग ${n + 1} में!`
            : `${epHintHindi}: मीरा ने तांबे के कांटे से पत्थर पर संकेत खोजा और ${loc.name} का नक्शा जगमगा उठा।`;

      const line1Phonetic =
        sIdx === 0
          ? isFirst
            ? 'Chandpur ki sookhi baawadi ke neeche chaalis saal se ek darwaaza band tha.'
            : `Bhaag ${n} ki shuruaat mein puraani chaabi chamak uthi aur seedhiyon ke neeche naya raasta khula.`
          : sIdx === sceneCount - 1
            ? isLast
              ? 'Teeno kaansya chakra ek saath ghoome aur poore shahar ka jal-dwaar surakshit khul gaya.'
              : `Bhaag ${n} ke ant mein andhere se peetal ki lalten jal uthi, agla rahasya bhaag ${n + 1} mein!`
            : `${epHintPhonetic}: Meera ne taambe ke kaante se patthar par sanket khoja aur naksha jagmaga utha.`;

      const dialogueLine =
        sIdx % 2 === 1
          ? {
              speakerId: sIdx % 4 === 1 ? aarav.characterId : meera.characterId,
              speakerName: sIdx % 4 === 1 ? aarav.name : meera.name,
              voiceArchetype: (sIdx % 4 === 1 ? 'male_lead' : 'female_lead') as StoryVoiceArchetype,
              textHindi:
                sIdx % 4 === 1
                  ? `मीरा, भाग ${n} के इस स्तंभ पर देखो—1984 का गुप्त निशान अभी भी ताज़ा है!`
                  : `आरव, कदम ${sIdx + 1} संभालो—भाग ${n} की यह गूंज नीचे बड़े जल-कक्ष से आ रही है!`,
              phoneticTextForTts:
                sIdx % 4 === 1
                  ? `Meera, bhaag ${n} ke is stambh par dekho, 1984 ka gupt nishaan abhi bhi taaza hai!`
                  : `Aarav, kadam ${sIdx + 1} sambhaalo, bhaag ${n} ki yeh goonj neeche bade jal-kaksh se aa rahi hai!`,
              emotion: 'urgent',
              subtitleText:
                sIdx % 4 === 1
                  ? `मीरा, भाग ${n} में 1984 का गुप्त निशान देखो!`
                  : `आरव, यह गूंज नीचे जल-कक्ष से आ रही है (भाग ${n})!`,
            }
          : {
              speakerId: 'char_narrator',
              speakerName: 'कथावाचक',
              voiceArchetype: 'narrator' as const,
              textHindi: line1Hindi,
              phoneticTextForTts: line1Phonetic,
              emotion: sIdx === sceneCount - 1 ? 'dramatic' : 'mysterious',
              subtitleText: line1Hindi,
            };

      return {
        sceneId: `ep${n}_sc${sIdx + 1}`,
        sceneIndex: sIdx,
        durationTargetSec: avgSceneSec,
        locationId: loc.locationId,
        characterIds: activeChars,
        shotType,
        cameraAngle: `${shotType.replace(/_/g, ' ')} eye-level dynamic framing`,
        cameraMovement,
        action: `Episode ${n} Scene ${sIdx + 1}: ${epOutline.keyEvents[sIdx % epOutline.keyEvents.length]}`,
        emotion: sIdx === 0 ? 'curious' : sIdx === sceneCount - 1 ? (isLast ? 'triumphant' : 'shocked') : 'tense',
        backgroundDescription: loc.fullAppearanceDescription,
        foregroundElements: 'Misty stone railing, swaying brass lantern glow, drifting rain droplets',
        visualPrompt: `${bible.visualStyleLock.stylePromptPrefix}, ${shotType.replace(/_/g, ' ')} shot at ${loc.name}. ${aarav.fullAppearanceDescription}. ${loc.fullAppearanceDescription}. ${loc.lightingAndMood}.`,
        useBangMotionCard: useBangMotion,
        motionCardHeadline: useBangMotion
          ? isFirst && sIdx === 0
            ? bible.englishTitle.toUpperCase()
            : sIdx === sceneCount - 1
              ? isLast
                ? 'MYSTERY SOLVED'
                : `NEXT: EPISODE ${n + 1}`
              : epOutline.title
          : undefined,
        motionNotes: `${cameraMovement} with layered foreground parallax and ${sIdx === 0 ? 'immediate hook reveal' : 'character reaction'}`,
        transitionType: sIdx === 0 ? 'cut' : sIdx % 2 === 0 ? 'crossfade' : 'whip_pan',
        lightingAtmosphere: sIdx % 3 === 0 ? 'rain' : sIdx % 3 === 1 ? 'warm_glow' : 'dust_motes',
        musicCue: isLast && sIdx >= sceneCount - 2 ? 'resolution_warm' : sIdx % 2 === 0 ? 'mystery_tension' : 'suspense_pulse',
        sfxCues: sIdx === 0 ? ['rain_ambience', 'whoosh'] : sIdx % 2 === 1 ? ['footsteps', 'door_creak'] : ['suspense_riser'],
        dialogueLines: [dialogueLine],
      };
    });

    return {
      episodeNumber: n,
      title: epOutline.title,
      englishTitle: `${bible.englishTitle} — Ep ${n}`,
      synopsis: epOutline.objective,
      recap: n > 1 ? `पिछले एपिसोड में आरव और मीरा ने ${epOutline.keyEvents[0]} देखा।` : undefined,
      openingHook: scenes[0]!.dialogueLines[0]!.textHindi,
      episodeObjective: epOutline.objective,
      retentionBeats: [
        '0:03 — Immediate visual hook & mystery question',
        '0:30 — Acoustic clue discovery changes the stakes',
        '0:60 — Secret chamber reveal / tension escalation',
        isLast ? '0:85 — Complete emotional resolution' : '0:85 — Cliffhanger lantern reveal',
      ],
      endingBeat: epOutline.endingSummary,
      endingType: epOutline.endingType,
      thumbnailConcept: `Close-up animated dramatic lighting of Aarav holding the glowing brass key in front of the misty stepwell, Hindi text "${epOutline.title}"`,
      youtubeMetadata: {
        title: `${epOutline.title} | Ep ${n}/5 #HindiStory #AnimatedShorts`.slice(0, 98),
        description: `${epOutline.objective}\n\nSeries: ${bible.seriesTitle} (${bible.englishTitle})\nEpisode ${n} of ${bible.fiveEpisodeMap.length}.\n#HindiAnimatedStory #MysteryShorts`,
        tags: ['hindi animated story', 'animated shorts series', 'mystery story hindi', 'storytelling shorts', `episode ${n}`],
      },
      scenes,
    };
  });
}

/**
 * Generates the cohesive StoryBible (including 5-episode arc, characters, locations, visual lock)
 * as an independently resumable stage.
 */
export async function generateStoryBibleOnly(params: {
  mode: 'mock' | 'live';
  llm: LLMAdapter;
  themeSelection: TrendToStorySelectionResult;
  episodesPerSeries: number;
  language?: string;
  revisionInstructions?: string;
}): Promise<StoryBible> {
  const { mode, llm, themeSelection, episodesPerSeries } = params;
  if (mode === 'mock' || llm.providerName === 'mock_llm') {
    return buildDeterministicMockStoryBible(themeSelection, episodesPerSeries);
  }

  const biblePrompt = [
    `You are the Lead Story Architect for a Hindi Animated Story Series Studio.`,
    `Develop ONE complete, 100% original ${episodesPerSeries}-episode serialized story bible inspired by this selected theme:`,
    `Theme: "${themeSelection.selectedTheme.themeTitle}"`,
    `Hook idea: ${themeSelection.selectedTheme.originalStoryHook}`,
    `Setting: ${themeSelection.selectedTheme.fictionalSetting}`,
    `Language: ${params.language ?? 'hi'} (seriesTitle and character names in Hindi with clean English subtitles/translations).`,
    params.revisionInstructions ? `Operator Revision Notes: ${params.revisionInstructions}` : '',
    ``,
    `REQUIREMENTS:`,
    `- Original modern characters, intense personal stakes (betrayal, secret deception, digital trap, or life-altering discovery), zero copyrighted IP, zero real-person allegations.`,
    `- Include a shocking 0:25 midpoint reversal twist where the protagonist realizes something sinister or unexpected about someone or something they trusted.`,
    `- Avoid slow poetic exposition or cliché tropes (no time loops, haunted trains, magic keys, or glowing lanterns).`,
    `- Every recurring character must have permanent visual identity (faceAndBodyProportions, hairstyle, clothesAndAccessories, fullAppearanceDescription, expressionStates, voiceArchetype).`,
    episodesPerSeries === 1
      ? `- Map out 1 complete self-contained thriller/drama episode (fiveEpisodeMap with length 1, endingType "resolution") with an immediate danger/shock opening, escalating confrontation, 0:25 twist, and gripping final payoff.`
      : `- Map out exactly ${episodesPerSeries} connected episodes where Episodes 1-${episodesPerSeries - 1} end on compelling cliffhangers and Episode ${episodesPerSeries} resolves the central conflict completely.`,
    `- Include 2 to 4 recurring characters (first can be off-screen narrator voiceArchetype="narrator", plus 2 distinct visual lead characters with rich fullAppearanceDescription, hairstyle, clothesAndAccessories, faceAndBodyProportions >=20 chars).`,
    `- Include 2 to 4 distinct locations in "locations" (e.g. loc_1, loc_2) for multi-scene visual variety.`,
    `- Return strict JSON matching these EXACT keys (do not omit or rename any key):`,
    `{`,
    `  "seriesTitle": "Hindi title", "englishTitle": "English title", "oneLineConcept": "string", "detailedPremise": "string (>=30 chars)",`,
    `  "genre": "string", "tone": "string", "targetAudience": "string", "mainMysteryOrConflict": "string (>=15 chars)",`,
    `  "threeActArc": { "beginning": "string", "middle": "string", "ending": "string" },`,
    `  "characters": [{ "characterId": "char_aarav", "name": "string", "role": "string", "fullAppearanceDescription": "detailed visual appearance >=20 chars", "faceAndBodyProportions": "string >=10 chars", "hairstyle": "string", "clothesAndAccessories": "string >=10 chars", "personality": "string >=10 chars", "motivations": "string >=10 chars", "voiceDescription": "string >=10 chars", "voiceArchetype": "narrator|male_lead|female_lead|older_mentor|younger_character|antagonist", "expressionStates": ["curious","tense","relieved"] }],`,
    `  "locations": [{ "locationId": "loc_station", "name": "string", "fullAppearanceDescription": "string >=15 chars", "lightingAndMood": "string", "timeOfDay": "Night" }],`,
    `  "visualStyleLock": { "artStyle": "string >=10 chars", "stylePromptPrefix": "cinematic stylized 2D animated illustration style prefix >=15 chars", "negativePrompt": "blurry, deformed, watermark, text, collage", "colourPaletteHexes": ["#0D1B2A","#E09F3E","#2A9D8F"], "lightingDirection": "string" },`,
    `  "recurringProps": [{ "propId": "prop_1", "name": "string", "description": "string >=8 chars", "significance": "string >=8 chars" }],`,
    `  "storyRules": ["rule 1", "rule 2", "rule 3"],`,
    `  "fiveEpisodeMap": [{ "episodeNumber": 1, "title": "string", "objective": "string >=10 chars", "keyEvents": ["event 1","event 2"], "endingType": "resolution", "endingSummary": "string >=10 chars" }],`,
    `  "originalityReport": { "isOriginal": true, "inspirationSummary": "string >=10 chars", "antiCopyChecks": ["check 1","check 2"], "copyrightRisk": "low" }`,
    `}`,
  ].join('\n');

  return llm.generateStructured(biblePrompt, StoryBibleSchema, {
    stage: 'story_bible_generation',
    temperature: 0.45,
    maxOutputTokens: 8192,
  });
}

export const StoryFactCheckResultSchema = z.object({
  passed: z.boolean(),
  originalityVerified: z.boolean(),
  noRealPersonDefamation: z.boolean(),
  noCopyrightedIp: z.boolean(),
  sourceGroundingSummary: z.string().min(10),
  verifiedClaimsCount: z.coerce.number().int().min(1),
  issues: z.array(z.string()).default([]),
});

/**
 * Verifies StoryBible originality, anti-copyright safety, and source provenance
 * under the dedicated Fact Checking Agent before visual generation begins.
 */
export async function verifyStoryFactAndOriginality(params: {
  mode: 'mock' | 'live';
  llm: LLMAdapter;
  storyBible: StoryBible;
  themeSelection: TrendToStorySelectionResult;
}): Promise<z.infer<typeof StoryFactCheckResultSchema>> {
  if (params.mode === 'mock' || params.llm.providerName === 'mock_llm') {
    const visualChars = params.storyBible.characters.filter((c) => c.voiceArchetype !== 'narrator');
    const passed = params.storyBible.originalityReport.isOriginal && visualChars.length >= 1;
    return {
      passed,
      originalityVerified: params.storyBible.originalityReport.isOriginal,
      noRealPersonDefamation: !params.themeSelection.selectedTheme.containsRealPersonAllegation,
      noCopyrightedIp: !params.themeSelection.selectedTheme.referencesCopyrightedIp,
      sourceGroundingSummary: `Verified original fictional story inspired by ${params.themeSelection.researchSources.length} trend signal(s) with ${visualChars.length} visual character(s).`,
      verifiedClaimsCount: Math.max(1, params.themeSelection.researchSources.length),
      issues: passed ? [] : ['StoryBible failed originality or visual character check'],
    };
  }

  const prompt = [
    `You are the Fact Checking & Compliance Gate Agent for an animated story studio.`,
    `Inspect this StoryBible and trend source provenance:`,
    `Series: "${params.storyBible.seriesTitle}" (${params.storyBible.englishTitle})`,
    `Premise: ${params.storyBible.detailedPremise}`,
    `Characters: ${params.storyBible.characters.map((c) => `${c.name} (${c.role})`).join(', ')}`,
    `Selected inspiration theme: ${params.themeSelection.selectedTheme.themeTitle}`,
    `Research sources count: ${params.themeSelection.researchSources.length}`,
    `Verify:`,
    `1. Zero defamation or false allegations against real living people.`,
    `2. Zero copied movies, TV shows, anime, books, or copyrighted character names.`,
    `3. Coherent fictional setting grounded cleanly as fictional entertainment inspired by public trends.`,
    `Return strict JSON matching { passed, originalityVerified, noRealPersonDefamation, noCopyrightedIp, sourceGroundingSummary, verifiedClaimsCount, issues }.`,
  ].join('\n');

  return params.llm.generateStructured(prompt, StoryFactCheckResultSchema, {
    stage: 'fact_check',
    temperature: 0.1,
  });
}

/**
 * Generates one episode's script and scene breakdown strictly from the persisted StoryBible,
 * allowing Episodes 1..5 to execute as independent, resumable BullMQ episode plans.
 */
export async function generateSingleEpisodeScript(params: {
  mode: 'mock' | 'live';
  llm: LLMAdapter;
  storyBible: StoryBible;
  episodeNumber: number;
  targetDurationSec: number;
  minDurationSec: number;
  maxDurationSec: number;
  revisionInstructions?: string;
}): Promise<EpisodeScriptPackage> {
  const { mode, llm, storyBible, episodeNumber, targetDurationSec, minDurationSec, maxDurationSec } = params;

  if (mode === 'mock' || llm.providerName === 'mock_llm') {
    const allMock = buildDeterministicMockEpisodeScripts(storyBible, targetDurationSec);
    const match = allMock.find((e) => e.episodeNumber === episodeNumber);
    if (!match) {
      throw new Error(`Missing mock script definition for Episode ${episodeNumber}`);
    }
    return match;
  }

  const epMap =
    storyBible.fiveEpisodeMap.find((m) => m.episodeNumber === episodeNumber) ??
    storyBible.fiveEpisodeMap[episodeNumber - 1];
  if (!epMap) {
    throw new Error(`StoryBible fiveEpisodeMap missing entry for Episode ${episodeNumber}`);
  }

  const prevOutline =
    episodeNumber > 1
      ? storyBible.fiveEpisodeMap.find((m) => m.episodeNumber === episodeNumber - 1)
      : undefined;

  const { sceneCount, avgSceneSec } = computeEpisodeScenePlan(targetDurationSec);
  const episodesPerSeries = storyBible.fiveEpisodeMap.length;

  const epPrompt = [
    `You are writing Episode ${epMap.episodeNumber} of ${episodesPerSeries} for the animated Hindi Shorts series "${storyBible.seriesTitle}" (${storyBible.englishTitle}).`,
    `Story Bible Premise: ${storyBible.detailedPremise}`,
    `Visual Style Lock: ${storyBible.visualStyleLock.stylePromptPrefix}`,
    `Characters (USE EXACT characterId and appearance):`,
    ...storyBible.characters.map(
      (c) => `- ${c.characterId} (${c.name}, voice=${c.voiceArchetype}): ${c.fullAppearanceDescription}`
    ),
    `Locations (USE EXACT locationId):`,
    ...storyBible.locations.map((l) => `- ${l.locationId} (${l.name}): ${l.fullAppearanceDescription}`),
    `Episode ${epMap.episodeNumber} Plan: ${epMap.title} | Objective: ${epMap.objective} | Ending: ${epMap.endingType} (${epMap.endingSummary})`,
    prevOutline ? `Previous Episode Context: ${prevOutline.objective} -> Cliffhanger: ${prevOutline.endingSummary}` : '',
    params.revisionInstructions ? `Revision instructions: ${params.revisionInstructions}` : '',
    ``,
    `REQUIREMENTS:`,
    `- Target duration: ~${targetDurationSec}s (strictly within ${minDurationSec}-${maxDurationSec}s) using ${sceneCount} dynamic scenes (~${avgSceneSec}s each).`,
    `- MANDATORY PACING BEAT SHEET: Scene 0 (0:00-0:08) drops straight into an urgent crisis or shock statement; Scene 1 (0:08-0:17) escalates conflict; Scene 2 (0:17-0:25) is an intense evidence/UI/phone visual insert shot (` + "`characterIds: []`" + `) revealing a crucial clue; Scene 3 (0:25-0:34) delivers a jaw-dropping REVERSAL TWIST in a SECOND distinct location (` + "`locations[1]`" + `); Scene 4 (0:34-0:42) shows close-up betrayal reaction; Scene 5 (0:42-0:50) lands a punchy wide confrontation reveal & chilling final line.`,
    `- Write tight, punchy spoken Hindi totaling ~${Math.round(targetDurationSec * 2.75)} words across ${sceneCount} scenes (STRICTLY 21-24 Hindi words per dialogueLine, NEVER under 20 or over 25 words per line, so natural Hindi TTS finishes squarely between ${minDurationSec}s and ${maxDurationSec}s).`,
    targetDurationSec <= 65
      ? `- Keep dialogueLines to EXACTLY 1 line of 21-24 Hindi words per scene (${sceneCount} total TTS lines across the episode, alternating cleanly between lead characters) so natural speech finishes around ~48-51s.`
      : '',
    `- MULTI-LOCATION & VISUAL VARIETY: Give EVERY scene a visually distinct backgroundDescription (e.g. dark computer desk, wooden hallway door, glowing waveform laptop close-up, cozy living-hall sofa by warm lamp, apartment balcony overlooking night city skyline) across at least 2 distinct locationIds. Keep backgroundDescription clean G-rated scenery (avoid words like "bed", "bedroom", "sleeping", "police", "blood", or "bomber" inside backgroundDescription).`,
    `- VISUAL SHOT VARIETY: Use ` + "`characterIds: [\"...\"]`" + ` in 4 or 5 scenes (mixing ` + "`close_up`" + `, ` + "`over_the_shoulder`" + `, ` + "`low_angle`" + `, ` + "`reaction`" + `, ` + "`cinematic_reveal`" + `) AND use ` + "`characterIds: []`" + ` on Scene 2 (evidence/screen/object close-up with ` + "`shotType: \"pov\"`" + `) so pure AI visual evidence fills the screen without character overlays. CRITICAL: Even when ` + "`characterIds` is `[]`" + `, Scene 2 STILL MUST have ` + "`dialogueLines`" + ` with EXACTLY 1 spoken Hindi voiceover line (18-22 words, attributed to a character speakerId) — NEVER return ` + "`dialogueLines: []`" + `.`,
    `- Vary cameraMovement across consecutive scenes and set transitionType strictly from ("crossfade"|"whip_pan"|"iris_reveal"|"cut"|"flash_dissolve").`,
    `- For EVERY dialogueLine, provide BOTH readable Hindi Devanagari ("textHindi" & "subtitleText") AND pronounceable Romanized Hindi ("phoneticTextForTts")!`,
    `- Return strict JSON with EXACT keys:`,
    `{ "episodes": [{`,
    `  "episodeNumber": ${epMap.episodeNumber}, "title": "string", "englishTitle": "string", "synopsis": "string >=15 chars",`,
    `  "openingHook": "string >=8 chars", "episodeObjective": "string >=10 chars",`,
    `  "retentionBeats": ["0:03 ...", "0:45 ..."], "endingBeat": "string >=10 chars", "endingType": "${epMap.endingType}",`,
    `  "thumbnailConcept": "string >=10 chars",`,
    `  "youtubeMetadata": { "title": "string (5-100 chars)", "description": "string >=20 chars", "tags": ["hindi story","animated shorts","mystery"] },`,
    `  "scenes": [{`,
    `    "sceneId": "scene_01", "sceneIndex": 0, "durationTargetSec": ${avgSceneSec}, "locationId": "${storyBible.locations[0]?.locationId ?? 'loc_1'}",`,
    `    "characterIds": ["non-narrator characterId strings"],`,
    `    "shotType": "wide_establishing|medium|close_up|over_the_shoulder|pov|low_angle|high_angle|reaction|cinematic_reveal",`,
    `    "cameraAngle": "string", "cameraMovement": "push_in|pull_back|pan_left|pan_right|tilt_up|tilt_down|parallax_drift|tracking",`,
    `    "action": "string", "emotion": "string", "backgroundDescription": "string >=10 chars", "foregroundElements": "string",`,
    `    "visualPrompt": "detailed English scene illustration prompt >=15 chars",`,
    `    "useBangMotionCard": false, "motionNotes": "string >=5 chars",`,
    `    "transitionType": "crossfade|whip_pan|iris_reveal|cut|flash_dissolve",`,
    `    "lightingAtmosphere": "rain|dust_motes|warm_glow|moonlight|neon_flicker|none",`,
    `    "musicCue": "mystery_tension|emotional_piano|hopeful_rise|suspense_pulse|resolution_warm",`,
    `    "sfxCues": ["rain_ambience","footsteps","door_creak","thunder","wind","suspense_riser","whoosh","heartbeat"],`,
    `    "dialogueLines": [{ "speakerId": "char_id", "speakerName": "Name", "voiceArchetype": "narrator|male_lead|female_lead|older_mentor|younger_character|antagonist", "textHindi": "Hindi Devanagari", "phoneticTextForTts": "Romanized Hindi", "emotion": "tense", "subtitleText": "Hindi Devanagari" }]`,
    `  }]`,
    `}] }`,
  ].join('\n');

  const res = await llm.generateStructured(epPrompt, FiveEpisodeScriptsResponseSchema, {
    stage: `story_script_ep_${epMap.episodeNumber}`,
    temperature: 0.55,
    maxOutputTokens: 8192,
  });
  const ep = res.episodes[0];
  if (!ep) {
    throw new Error(`LLM returned empty script for Episode ${epMap.episodeNumber}`);
  }
  return { ...ep, episodeNumber: epMap.episodeNumber };
}

/**
 * Centralized Story Intelligence Engine: generates the cohesive StoryBible first,
 * then generates all 5 connected episode scripts strictly bound to that StoryBible.
 */
export async function generateStoryBibleAndEpisodes(params: {
  mode: 'mock' | 'live';
  llm: LLMAdapter;
  themeSelection: TrendToStorySelectionResult;
  episodesPerSeries: number;
  targetDurationSec: number;
  minDurationSec: number;
  maxDurationSec: number;
  language?: string;
  revisionInstructions?: string;
}): Promise<{ storyBible: StoryBible; episodes: EpisodeScriptPackage[] }> {
  const storyBible = await generateStoryBibleOnly({
    mode: params.mode,
    llm: params.llm,
    themeSelection: params.themeSelection,
    episodesPerSeries: params.episodesPerSeries,
    language: params.language,
    revisionInstructions: params.revisionInstructions,
  });

  if (params.mode === 'mock' || params.llm.providerName === 'mock_llm') {
    const episodes = buildDeterministicMockEpisodeScripts(storyBible, params.targetDurationSec);
    return { storyBible, episodes };
  }

  const episodes: EpisodeScriptPackage[] = [];
  for (const epMap of storyBible.fiveEpisodeMap.slice(0, params.episodesPerSeries)) {
    const ep = await generateSingleEpisodeScript({
      mode: params.mode,
      llm: params.llm,
      storyBible,
      episodeNumber: epMap.episodeNumber,
      targetDurationSec: params.targetDurationSec,
      minDurationSec: params.minDurationSec,
      maxDurationSec: params.maxDurationSec,
      revisionInstructions: params.revisionInstructions,
    });
    episodes.push(ep);
  }

  return { storyBible, episodes };
}
