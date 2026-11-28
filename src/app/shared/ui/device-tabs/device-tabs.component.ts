import { Component, inject, computed, ViewChild, ElementRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MonitorService } from '@core/services/monitor.service';
import { Device, AppUsageStat, DataUsage } from '@core/models/monitor-item.model';

export interface DateOption {
  key: string;
  label: string;
  isToday: boolean;
  hasData: boolean;
}

interface CanvasStroke {
  color: string;
  width: number;
  points: { x: number; y: number }[];
}

@Component({
  selector: 'app-device-tabs',
  imports: [CommonModule, FormsModule],
  templateUrl: './device-tabs.component.html',
  styleUrl: './device-tabs.component.scss'
})
export class DeviceTabsComponent {
  @ViewChild('doodleCanvas') doodleCanvasRef?: ElementRef<HTMLCanvasElement>;

  readonly monitorService = inject(MonitorService);
  showAppUsage = false;
  showRemoteSongPanel = false;
  showDoodlePanel = false;

  songUrl = typeof localStorage !== 'undefined' ? (localStorage.getItem('mylove_remote_song_url') || '') : '';
  songTitle = typeof localStorage !== 'undefined' ? (localStorage.getItem('mylove_remote_song_title') || 'Our Wedding Song 💍') : 'Our Wedding Song 💍';
  volumePercent = 80;
  loopSong = false;
  respectCall = true;

  // Multi-page Draw Over Screen state
  readonly doodleColors = ['#F43F5E', '#EC4899', '#22D3EE', '#FBBF24', '#34D399', '#F8FAFC'];
  doodlePages: CanvasStroke[][] = [[]];
  currentDoodlePage = 0;
  doodleColor = '#F43F5E';
  doodleWidth = 7;
  doodleNote = '';
  private isDrawing = false;
  private activeStroke: CanvasStroke | null = null;

  readonly selectedHistoryDate = this.monitorService.selectedHistoryDate;
  readonly isHistoryLoading = this.monitorService.isHistoryLoading;

  selectDevice(deviceId: string): void {
    this.monitorService.setDevice(deviceId);
  }

  isDeviceActive(deviceId: string): boolean {
    return this.monitorService.selectedDevice() === deviceId;
  }

  getActiveDevice(): Device | undefined {
    const activeId = this.monitorService.selectedDevice();
    return this.monitorService.devices().find(d => d.id === activeId || d.deviceId === activeId);
  }

  getTotalAllDevicesCount(): number {
    return this.monitorService.devices().reduce((sum, d) => sum + (d.totalCount || 0), 0);
  }

  selectHistoryDate(dateKey: string): void {
    this.monitorService.selectedHistoryDate.set(dateKey);
  }

  formatDateLabel(dateStr: string): string {
    if (!dateStr || dateStr === 'TODAY') return 'Today';
    const today = new Date().toISOString().slice(0, 10);
    if (dateStr === today) return 'Today';

    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    if (dateStr === yesterday) return 'Yesterday';

    const [y, m, d] = dateStr.split('-').map(Number);
    if (!isNaN(y) && !isNaN(m) && !isNaN(d)) {
      const dateObj = new Date(y, m - 1, d);
      return dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    }
    return dateStr;
  }

  readonly availableDates = computed<DateOption[]>(() => {
    const dates: DateOption[] = [];
    dates.push({
      key: 'TODAY',
      label: 'Today',
      isToday: true,
      hasData: true
    });

    const history = this.monitorService.usageHistory();
    const todayStr = new Date().toISOString().slice(0, 10);

    for (const entry of history) {
      if (entry.date && entry.date !== todayStr) {
        dates.push({
          key: entry.date,
          label: this.formatDateLabel(entry.date),
          isToday: false,
          hasData: (entry.dataUsage?.totalBytes || 0) > 0 || (entry.appUsage?.length || 0) > 0
        });
      }
    }

    return dates;
  });

  readonly displayedDataUsage = computed<DataUsage | undefined>(() => {
    const dateKey = this.selectedHistoryDate();
    const currentDevice = this.getActiveDevice();
    if (!currentDevice) return undefined;

    if (dateKey === 'TODAY') {
      return currentDevice.dataUsage;
    }

    const historyEntry = this.monitorService.usageHistory().find(h => h.date === dateKey);
    return historyEntry?.dataUsage;
  });

  readonly displayedAppUsage = computed<AppUsageStat[]>(() => {
    const dateKey = this.selectedHistoryDate();
    const currentDevice = this.getActiveDevice();
    if (!currentDevice) return [];

    if (dateKey === 'TODAY') {
      return currentDevice.appUsage || [];
    }

    const historyEntry = this.monitorService.usageHistory().find(h => h.date === dateKey);
    return historyEntry?.appUsage || [];
  });

  readonly totalForegroundMs = computed<number>(() => {
    const apps = this.displayedAppUsage();
    return apps.reduce((sum, a) => sum + (a.foregroundTimeMs || 0), 0);
  });

  toggleAppUsage(): void {
    this.showAppUsage = !this.showAppUsage;
  }

  toggleRemoteSongPanel(): void {
    this.showRemoteSongPanel = !this.showRemoteSongPanel;
  }

  saveSongPrefs(): void {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('mylove_remote_song_url', this.songUrl.trim());
      localStorage.setItem('mylove_remote_song_title', this.songTitle.trim() || 'Our Wedding Song 💍');
    }
  }

  triggerPlaySong(): void {
    this.saveSongPrefs();
    this.monitorService.sendDeviceCommand('PLAY_SONG', {
      songUrl: this.songUrl.trim(),
      songTitle: this.songTitle.trim() || 'Our Wedding Song 💍',
      volumePercent: this.volumePercent,
      loop: this.loopSong,
      respectCall: this.respectCall
    });
  }

  triggerStopSong(): void {
    this.monitorService.sendDeviceCommand('STOP_SONG');
  }

  triggerLiveSync(): void {
    this.monitorService.syncLiveUsageViaPush();
  }

  toggleDoodlePanel(): void {
    this.showDoodlePanel = !this.showDoodlePanel;
    if (this.showDoodlePanel) {
      setTimeout(() => this.redrawDoodleCanvas(), 30);
    }
  }

  selectDoodlePage(idx: number): void {
    this.currentDoodlePage = idx;
    this.redrawDoodleCanvas();
  }

  addDoodlePage(): void {
    if (this.doodlePages.length >= 6) return;
    this.doodlePages.push([]);
    this.currentDoodlePage = this.doodlePages.length - 1;
    this.redrawDoodleCanvas();
  }

  undoDoodleStroke(): void {
    const strokes = this.doodlePages[this.currentDoodlePage];
    if (strokes && strokes.length > 0) {
      strokes.pop();
      this.redrawDoodleCanvas();
    }
  }

  clearCurrentDoodlePage(): void {
    this.doodlePages[this.currentDoodlePage] = [];
    this.activeStroke = null;
    this.redrawDoodleCanvas();
  }

  onDoodlePointerDown(ev: PointerEvent): void {
    const canvas = this.doodleCanvasRef?.nativeElement;
    if (!canvas) return;
    canvas.setPointerCapture(ev.pointerId);
    const rect = canvas.getBoundingClientRect();
    const pt = {
      x: Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width))),
      y: Math.max(0, Math.min(1, (ev.clientY - rect.top) / Math.max(1, rect.height)))
    };
    this.isDrawing = true;
    this.activeStroke = { color: this.doodleColor, width: this.doodleWidth, points: [pt] };
    this.redrawDoodleCanvas();
  }

  onDoodlePointerMove(ev: PointerEvent): void {
    if (!this.isDrawing || !this.activeStroke) return;
    const canvas = this.doodleCanvasRef?.nativeElement;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const pt = {
      x: Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width))),
      y: Math.max(0, Math.min(1, (ev.clientY - rect.top) / Math.max(1, rect.height)))
    };
    this.activeStroke.points.push(pt);
    this.redrawDoodleCanvas();
  }

  onDoodlePointerUp(): void {
    if (!this.isDrawing) return;
    this.isDrawing = false;
    if (this.activeStroke && this.activeStroke.points.length > 0) {
      this.doodlePages[this.currentDoodlePage].push(this.activeStroke);
    }
    this.activeStroke = null;
    this.redrawDoodleCanvas();
  }

  redrawDoodleCanvas(): void {
    const canvas = this.doodleCanvasRef?.nativeElement;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const strokes = [...(this.doodlePages[this.currentDoodlePage] || [])];
    if (this.activeStroke) strokes.push(this.activeStroke);

    for (const s of strokes) {
      if (!s.points.length) continue;
      ctx.strokeStyle = s.color;
      ctx.fillStyle = s.color;
      ctx.lineWidth = s.width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      if (s.points.length === 1) {
        ctx.beginPath();
        ctx.arc(s.points[0].x * w, s.points[0].y * h, s.width / 2, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }

      ctx.beginPath();
      ctx.moveTo(s.points[0].x * w, s.points[0].y * h);
      for (let i = 1; i < s.points.length; i++) {
        ctx.lineTo(s.points[i].x * w, s.points[i].y * h);
      }
      ctx.stroke();
    }
  }

  async sendDoodleToPhone(): Promise<void> {
    const payloadPages = this.doodlePages
      .map((strokes, idx) => ({ pageIndex: idx, strokes }))
      .filter(p => p.strokes.length > 0);
    await this.monitorService.sendDoodleToDevice(payloadPages, this.doodleNote.trim(), 'Website');
  }

  formatBytes(bytes: number | undefined): string {
    if (!bytes || bytes <= 0) return '0 MB';
    const mb = bytes / (1024 * 1024);
    if (mb >= 1024) {
      return (mb / 1024).toFixed(2) + ' GB';
    }
    return mb.toFixed(1) + ' MB';
  }

  formatLastUpdated(dateStr: string | Date | undefined | null): string {
    if (!dateStr) return 'Awaiting sync';
    const date = new Date(dateStr);
    const diffMs = Date.now() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return `${diffMins}m ago`;
    const diffHours = Math.floor(diffMins / 60);
    if (diffHours < 24) return `${diffHours}h ago`;
    return date.toLocaleDateString();
  }

  formatDuration(ms: number | undefined): string {
    if (!ms || ms <= 0) return '0m';
    const totalMinutes = Math.floor(ms / 60000);
    if (totalMinutes < 1) return '< 1m';
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours > 0) {
      return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    }
    return `${minutes}m`;
  }

  getMaxForegroundMs(apps: AppUsageStat[] | undefined): number {
    if (!apps || apps.length === 0) return 1;
    return Math.max(...apps.map(a => a.foregroundTimeMs || 0), 1);
  }

  getUsagePercent(appMs: number, maxMs: number): number {
    if (!maxMs || maxMs <= 0) return 0;
    return Math.min(100, Math.max(8, Math.round((appMs / maxMs) * 100)));
  }
}
