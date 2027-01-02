import React, { useCallback, useState } from 'react';
import { ChevronUp, Mic, MicOff, Video, VideoOff } from 'lucide-react';
import type { MediaDeviceKindIn, MediaDeviceOption, MediaSession } from '../../../../api/media/mediaSession';
import {
  MenuContent,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuTrigger,
} from '../../../../components/ui/menu';
import { cn } from '../../../../lib/cn';
import { useAchilles } from '../../../../store/AchillesContext';
import { ControlButton, controlButtonClass } from './ControlButton';

export const DEVICE_CHANGE_FAILED = 'Could not change the device';

const INPUT_KIND: Record<'microphone' | 'camera', MediaDeviceKindIn> = {
  microphone: 'audioinput',
  camera: 'videoinput',
};

export interface DeviceToggleButtonProps {
  kind: 'microphone' | 'camera';
  /** Whether the device is on. Off is red. */
  on: boolean;
  onToggle: () => void;
  session: MediaSession | null;
  /** Shows a failure inline in the bar. Without it, a toast (invisible in fullscreen). */
  onError?: (message: string) => void;
  /** The icon button's name, for example "Turn off microphone". */
  ariaLabel: string;
  /** True shows the Mute/Stop video words at any width, false hides them; omitted keeps the container rule. */
  labelVisible?: boolean;
  className?: string;
}

/**
 * A mic or camera toggle, split Zoom-style with a narrow chevron that lists the devices. The
 * chevron renders only when the session can list devices (the simulated stage and LiveKit can).
 */
export const DeviceToggleButton: React.FC<DeviceToggleButtonProps> = ({
  kind,
  on,
  onToggle,
  session,
  onError,
  ariaLabel,
  labelVisible,
  className,
}) => {
  const { showToast } = useAchilles();
  const [devices, setDevices] = useState<MediaDeviceOption[] | null>(null);
  const [activeId, setActiveId] = useState<string | undefined>(undefined);

  const isMic = kind === 'microphone';
  const inputKind = INPUT_KIND[kind];
  const canChoose = Boolean(session?.listDevices);
  const Icon = isMic ? (on ? Mic : MicOff) : on ? Video : VideoOff;
  const label = isMic ? (on ? 'Mute' : 'Unmute') : on ? 'Stop video' : 'Start video';

  const reportFailure = useCallback(() => {
    if (onError) {
      onError(DEVICE_CHANGE_FAILED);
    } else {
      showToast(DEVICE_CHANGE_FAILED, undefined, 'info');
    }
  }, [onError, showToast]);

  // Devices are read when the list opens, so a plugged-in headset appears without a reload.
  const loadDevices = async (open: boolean) => {
    if (!open || !session?.listDevices) return;
    setDevices(null);
    setActiveId(session.getActiveDevice?.(inputKind));
    try {
      setDevices(await session.listDevices(inputKind));
    } catch {
      setDevices([]);
    }
  };

  const chooseDevice = async (deviceId: string) => {
    if (!session?.switchDevice) return;
    try {
      await session.switchDevice(inputKind, deviceId);
      setActiveId(deviceId);
    } catch {
      reportFailure();
    }
  };

  return (
    <div className={cn('inline-flex items-center gap-0.5', className)}>
      <ControlButton
        icon={Icon}
        label={label}
        labelVisible={labelVisible}
        aria-label={ariaLabel}
        danger={!on}
        joined={canChoose ? 'start' : null}
        onClick={onToggle}
      />
      {canChoose && (
        <MenuRoot onOpenChange={(open) => void loadDevices(open)}>
          <MenuTrigger
            aria-label={isMic ? 'Choose microphone' : 'Choose camera'}
            className={controlButtonClass({ danger: !on, joined: 'end' })}
          >
            <ChevronUp aria-hidden="true" className="h-4 w-4" />
          </MenuTrigger>
          <MenuContent aria-label={isMic ? 'Microphones' : 'Cameras'} side="top" align="end">
            {devices === null && <MenuItem disabled>Loading devices...</MenuItem>}
            {devices !== null && devices.length === 0 && <MenuItem disabled>No devices found</MenuItem>}
            {devices !== null && devices.length > 0 && (
              <MenuRadioGroup value={activeId ?? ''} onValueChange={(value) => void chooseDevice(String(value))}>
                {devices.map((device) => (
                  <MenuRadioItem key={device.deviceId} value={device.deviceId}>
                    {device.label}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            )}
          </MenuContent>
        </MenuRoot>
      )}
    </div>
  );
};
