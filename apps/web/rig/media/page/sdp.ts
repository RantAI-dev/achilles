export interface Section {
  mid: string;
  kind: string;
  direction: string;
  /** Payload numbers in the order of preference. */
  payloads: number[];
  /** Name of the codec by payload number, in lower case. */
  codecs: Map<number, string>;
  extensions: Map<number, string>;
}

const DIRECTIONS = ['sendrecv', 'sendonly', 'recvonly', 'inactive'];
const DEPENDENCY_DESCRIPTOR = 'dependency-descriptor-rtp-header-extension';

export function sectionsOf(sdp: string): Section[] {
  const sections: Section[] = [];
  for (const line of sdp.split(/\r?\n/)) {
    const media = /^m=(\w+) \d+ \S+ (.*)$/.exec(line);
    if (media) {
      const payloads = media[2]!.split(' ').map(Number).filter(Number.isInteger);
      sections.push({ mid: '', kind: media[1]!, direction: 'sendrecv', payloads, codecs: new Map(), extensions: new Map() });
      continue;
    }
    const section = sections.at(-1);
    if (!section || !line.startsWith('a=')) continue;
    const [name, value = ''] = line.slice(2).split(/:(.*)/s);
    if (name === 'mid') section.mid = value;
    else if (DIRECTIONS.includes(name!)) section.direction = name!;
    const mapped = /^(\d+)(?:\/\w+)? ([^/\s]+\S*)/.exec(value);
    if (name === 'rtpmap' && mapped) section.codecs.set(Number(mapped[1]), mapped[2]!.split('/')[0]!.toLowerCase());
    if (name === 'extmap' && mapped) section.extensions.set(Number(mapped[1]), mapped[2]!);
  }
  return sections;
}

export interface AgreedSection {
  mid: string;
  kind: string;
  /** As seen from this page. */
  direction: string;
  /** What this page sends first of all, in a section in which it sends. */
  first: string | null;
  /** `<name>:<number>` of the codecs that matter, as offered and as answered. */
  offered: string[];
  answered: string[];
  red: boolean;
  dependencyDescriptor: boolean;
}

const MATTERS = ['opus', 'red', 'vp8', 'h264'];
const FLIPPED: Record<string, string> = { sendonly: 'recvonly', recvonly: 'sendonly' };

const listed = ({ payloads, codecs, kind }: Section): string[] =>
  payloads.flatMap((payload) => {
    const name = codecs.get(payload);
    // For a picture `red` is another thing, a repair format nobody uses here.
    return name && MATTERS.includes(name) && !(name === 'red' && kind === 'video') ? [`${name}:${payload}`] : [];
  });

const describes = (section: Section): Set<number> =>
  new Set([...section.extensions].filter(([, uri]) => uri.includes(DEPENDENCY_DESCRIPTOR)).map(([id]) => id));

/** What offer and answer came to, for every section of sound and picture that is in use. */
export function agreement(local: string, remote: string, offeredByUs: boolean): AgreedSection[] {
  const answers = new Map(sectionsOf(remote).map((section) => [section.mid, section]));
  return sectionsOf(local).flatMap((ours) => {
    const theirs = answers.get(ours.mid);
    if (!theirs || (ours.kind !== 'audio' && ours.kind !== 'video')) return [];
    const direction = FLIPPED[theirs.direction] ?? theirs.direction;
    if (direction === 'inactive') return [];
    const [offer, answer] = offeredByUs ? [ours, theirs] : [theirs, ours];
    const [offered, answered] = [listed(offer), listed(answer)];
    const both = (name: string) => offered.some((c) => c.startsWith(name)) && answered.some((c) => c.startsWith(name));
    const ids = describes(theirs);
    return [{
      mid: ours.mid,
      kind: ours.kind,
      direction,
      // The sender takes the first codec the other side names.
      first: direction === 'recvonly' ? null : (theirs.codecs.get(theirs.payloads[0] ?? -1) ?? null),
      offered,
      answered,
      red: both('red:'),
      dependencyDescriptor: [...describes(ours)].some((id) => ids.has(id)),
    }];
  });
}

/**
 * Codecs of the pictures that whoever offers sends. An answer refuses a section with port 0, which in an
 * offer only says that the section shares the connection of another one.
 */
export function pictureCodecs(sdp: string, type: 'offer' | 'answer'): string[] {
  const [refused, directions] = type === 'offer' ? [null, ['sendonly', 'sendrecv']] : [/^m=video 0 /, ['recvonly', 'sendrecv']];
  const parts = sdp.split(/^(?=m=)/m).filter((part) => !refused?.test(part));
  const sending = sectionsOf(parts.join('')).filter(({ kind, direction }) => kind === 'video' && directions.includes(direction));
  return [...new Set(sending.flatMap(({ codecs }) => [...codecs.values()]))];
}
