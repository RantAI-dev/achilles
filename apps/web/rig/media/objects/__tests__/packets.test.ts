import { describe, expect, test } from 'bun:test';
import { clockOf, parsePackets, pictureLoss, seconds, soundFrames, soundLoss, startLoss, type AudioFrame, type Packet } from '../packets';

const packet = (pts: number, duration = 0.02, key = true): Packet => ({ stream: 1, pts, duration, size: 3, pos: 0, key });
const frame = (pts: number, samples = 960): AudioFrame => ({ pts, samples, rate: 48_000 });

describe('the packets of a finished file', () => {
  test('are read from what ffprobe prints', () => {
    const lines = 'stream_index=1|pts_time=-0.007000|duration_time=0.020000|size=283|pos=677|flags=K__|side_data|x=1\nstream_index=0|pts_time=N/A|duration_time=N/A|size=5|pos=N/A|flags=___\n\n';
    expect(parsePackets(lines)).toEqual([
      { stream: 1, pts: -0.007, duration: 0.02, size: 283, pos: 677, key: true },
      { stream: 0, pts: null, duration: 0, size: 5, pos: -1, key: false },
    ]);
  });

  test('pictures that start without a keyframe can not be judged', () => {
    expect(startLoss('stream v:0', [packet(0), packet(1, 1, false)])).toEqual([]);
    expect(startLoss('stream v:0', [packet(0, 1, false), packet(1)]).join()).toContain('does not start with a keyframe');
  });

  test('a picture less than there are packets is a loss', () => {
    expect(pictureLoss('stream v:0', 30, 30)).toEqual([]);
    expect(pictureLoss('stream v:0', 30, 29)).toEqual(['stream v:0: 30 packets stored, 29 pictures decoded']);
    expect(pictureLoss('stream v:0', 30, 31).length).toBe(1);
  });

  test('a sound frame or samples less than the packets hold are a loss', () => {
    const packets = [packet(0), packet(0.02), packet(0.04)];
    const frames = [frame(0), frame(0.02), frame(0.04)];
    expect(soundLoss('a', packets, frames)).toEqual([]);
    expect(soundLoss('a', packets, frames.slice(1)).join()).toContain('3 packets stored, 2 sound frames');
    expect(soundLoss('a', packets, [frame(0), frame(0.02, 480), frame(0.04)]).join()).toContain('less sound');
    // A gap or a trimmed end in the durations is no loss.
    expect(soundLoss('a', [packet(0, 2), packet(2), packet(2.02, 0.005)], frames)).toEqual([]);
  });

  test('how long a file runs, by its times and by its durations', () => {
    expect(seconds([packet(0), packet(5400)])).toBe(5400.02);
    expect(seconds([packet(100, 1), packet(101, 1)])).toBe(2);
    expect(seconds([packet(0, 3000), packet(0, 3000)])).toBe(6000);
    expect(seconds([])).toBe(0);
  });

  test('sound frames as ffmpeg names them', () => {
    const log = '[Parsed_ashowinfo_0 @ 0x1] [info] n:0 pts:0 pts_time:0.5 fmt:fltp channels:1 chlayout:mono rate:48000 nb_samples:960 checksum:1\n';
    expect(soundFrames(log)).toEqual([{ pts: 0.5, samples: 960, rate: 48000 }]);
  });

  test('the time of a sample is that of its packet, not the count of the samples before', () => {
    // A hole of 10 s between the second and third packet.
    const at = clockOf([frame(1), frame(1.02), frame(11.04)], 16_000);
    expect([at(0), at(320), at(640), at(800)]).toEqual([1, 1.02, 11.04, 11.05]);
    expect(at(5000)).toBeGreaterThan(11.04);
  });
});
