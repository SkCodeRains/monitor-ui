import { Injectable, inject, signal, computed, effect } from '@angular/core';
import { HttpClient, HttpContext } from '@angular/common/http';
import { firstValueFrom, Subscription } from 'rxjs';
import { environment } from '@env/environment';
import { MonitorItem, ApiResponse, NotificationCategory, Device, DailyUsage, GroupedCallContact, MessageThread, DeviceTimelineData } from '@model';
import { ToastService } from './toast.service';
import { TrashService } from './trash.service';
import { AuthService } from './auth.service';
import { NotificationParserService } from './notification-parser.service';
import { SKIP_LOADER } from '../interceptors/loading.interceptor';


@Injectable({
  providedIn: 'root'
})
export class MonitorService {
  private readonly http = inject(HttpClient);
  private readonly toast = inject(ToastService);
  private readonly trash = inject(TrashService);
  private readonly parser = inject(NotificationParserService);
  readonly auth = inject(AuthService);
  private readonly apiUrl = environment.apiUrl;

  // Primary reactive state using Angular Signals
  readonly items = signal<MonitorItem[]>([]);
  readonly selectedIds = signal<Set<string>>(new Set<string>());
  readonly selectedCategory = signal<NotificationCategory>('ALL');
  readonly isLoading = signal<boolean>(false);
  readonly isSaving = signal<boolean>(false);
  readonly searchTerm = signal<string>('');
  readonly isBackendOnline = signal<boolean>(true);
  readonly lastSynced = signal<Date | null>(null);
  readonly isAutoRefreshEnabled = signal<boolean>(false);
  readonly nowTick = signal<number>(Date.now());
  private pollingTimer: any = null;
  private loadItemsSub: Subscription | null = null;
  private cancelPreviousLoad: (() => void) | null = null;

  // Multi-Device State Signals
  readonly devices = signal<Device[]>([
    { id: 'iqoo_i2012', deviceId: 'iqoo_i2012', name: 'Vivo I2012', totalCount: 0 }
  ]);
  readonly selectedDevice = signal<string>('iqoo_i2012');

  // Daily Usage & App Screen Time History Signals
  readonly usageHistory = signal<DailyUsage[]>([]);
  readonly selectedHistoryDate = signal<string>('TODAY');
  readonly isHistoryLoading = signal<boolean>(false);

  // Dedicated Panels State Signals
  readonly groupedCalls = signal<GroupedCallContact[]>([]);
  readonly isCallsLoading = signal<boolean>(false);
  readonly callsSearchTerm = signal<string>('');
  readonly callsSelectedDate = signal<string>('');

  readonly messageThreads = signal<MessageThread[]>([]);
  readonly isMessagesLoading = signal<boolean>(false);
  readonly messagesSearchTerm = signal<string>('');
  readonly messagesSelectedDate = signal<string>('');
  readonly selectedThreadId = signal<string | null>(null);

  private static getTodayDateString(): string {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  readonly timelineData = signal<DeviceTimelineData | null>(null);
  readonly isTimelineLoading = signal<boolean>(false);
  readonly selectedTimelineDate = signal<string>(MonitorService.getTodayDateString());
  readonly isSendingCommand = signal<boolean>(false);
  private hasAutoSelectedDevice = false;

  // Server-Side Pagination State Signals
  readonly pageSize = signal<number>(100);
  readonly currentPage = signal<number>(1);
  readonly serverTotalItems = signal<number>(0);
  readonly serverTotalPages = signal<number>(1);
  readonly serverCategoryCounts = signal<Record<NotificationCategory, number>>({
    ALL: 0,
    WHATSAPP: 0,
    CALL: 0,
    SMS: 0,
    NOTIFICATION: 0,
    OTHER: 0
  });

  // Computed signals
  readonly totalCount = computed(() => this.serverTotalItems());
  readonly totalPages = computed(() => Math.max(1, this.serverTotalPages()));
  readonly categoryCounts = computed(() => this.serverCategoryCounts());
  readonly selectedCount = computed(() => this.selectedIds().size);

  // Since filtering and pagination occur on the server, filteredItems and paginatedItems
  // map directly to the current page slice returned by the backend
  readonly filteredItems = computed(() => this.items());
  readonly paginatedItems = computed(() => this.items());

  readonly currentDeviceName = computed(() => {
    const curId = this.selectedDevice();
    const found = this.devices().find(d => d.id === curId || d.deviceId === curId);
    return found ? found.name : curId;
  });

  readonly pageRangeText = computed(() => {
    const total = this.serverTotalItems();
    if (total === 0) return '0 of 0';
    const size = this.pageSize();
    const page = this.currentPage();
    const start = (page - 1) * size + 1;
    const end = Math.min(page * size, total);
    return `${start}-${end} of ${total}`;
  });

  readonly isAllSelected = computed(() => {
    const visible = this.paginatedItems();
    if (visible.length === 0) return false;
    const selected = this.selectedIds();
    return visible.every(item => selected.has(item.id));
  });

  readonly isSomeSelected = computed(() => {
    const visible = this.paginatedItems();
    if (visible.length === 0) return false;
    const selected = this.selectedIds();
    const count = visible.filter(item => selected.has(item.id)).length;
    return count > 0 && count < visible.length;
  });

  constructor() {
    // Effect: on auth token change, load items & devices
    effect(() => {
      const token = this.auth.token();
      if (token) {
        this.loadDevices();
        this.loadItems();
      } else {
        this.items.set([]);
        this.serverTotalItems.set(0);
        this.serverTotalPages.set(1);
        this.isLoading.set(false);
      }
    });

    // Reactive 1-second ticker for live timestamp calculations
    setInterval(() => {
      this.nowTick.set(Date.now());
    }, 1000);
  }

  /**
   * Select a specific device tab (e.g. 'OTHER', 'moto_g37', 'iqoo', 'motorola_motog37power')
   */
  setDevice(deviceId: string): void {
    this.hasAutoSelectedDevice = true;
    if (this.selectedDevice() !== deviceId) {
      this.selectedDevice.set(deviceId);
      this.selectedIds.set(new Set<string>());
      this.currentPage.set(1);
      this.selectedHistoryDate.set('TODAY');
      this.loadItems();
      this.loadUsageHistory(deviceId);
      this.loadGroupedCalls(true);
      this.loadGroupedMessages(true);
      this.loadTimelineSessions(true);
    }
  }

  /**
   * Fetch list of registered devices from GET /api/devices
   */
  async loadDevices(silent = true): Promise<void> {
    if (!this.auth.isAuthenticated()) return;

    try {
      const context = new HttpContext().set(SKIP_LOADER, true);
      const response = await firstValueFrom(
        this.http.get<ApiResponse<Device[]>>(`${this.apiUrl}/devices`, { context })
      );

      if (response && response.success && Array.isArray(response.devices)) {
        this.devices.set(response.devices);

        // Smart device selection: Only auto-switch away from 'OTHER' once on initial startup
        if (!this.hasAutoSelectedDevice && this.selectedDevice() === 'OTHER') {
          this.hasAutoSelectedDevice = true;
          const realDevices = response.devices.filter(d => d.id !== 'OTHER' && d.deviceId !== 'OTHER');
          if (realDevices.length > 0) {
            // Find phone with dataUsage or highest count
            const bestDev = realDevices.find(d => d.dataUsage && (d.dataUsage.totalBytes || 0) > 0)
              || realDevices.reduce((max, d) => (d.totalCount || 0) > (max.totalCount || 0) ? d : max, realDevices[0]);

            if (bestDev) {
              const bestId = bestDev.id || bestDev.deviceId;
              this.selectedDevice.set(bestId);
              this.loadUsageHistory(bestId);
              this.loadItems();
              this.loadGroupedCalls(true);
              this.loadGroupedMessages(true);
              this.loadTimelineSessions(true);
              return;
            }
          }
        }
        this.hasAutoSelectedDevice = true;

        // Ensure usage history is loaded for the currently selected device
        this.loadUsageHistory(this.selectedDevice());
      }
    } catch (err: any) {
      console.warn('Could not fetch devices list:', err);
    }
  }

  /**
   * Fetch daily usage & app screen time history from GET /api/devices/:deviceId/usage-history
   */
  async loadUsageHistory(deviceId?: string, days = 7): Promise<void> {
    const devId = deviceId || this.selectedDevice();
    if (!devId || devId === 'ALL') {
      this.usageHistory.set([]);
      return;
    }

    this.isHistoryLoading.set(true);
    try {
      const context = new HttpContext().set(SKIP_LOADER, true);
      const response = await firstValueFrom(
        this.http.get<ApiResponse<DailyUsage[]>>(`${this.apiUrl}/devices/${devId}/usage-history?days=${days}`, { context })
      );

      if (response && response.success && Array.isArray(response.history)) {
        this.usageHistory.set(response.history);
      } else if (response && Array.isArray(response.data)) {
        this.usageHistory.set(response.data);
      } else {
        this.usageHistory.set([]);
      }
    } catch (err: any) {
      console.warn('Could not fetch usage history:', err);
      this.usageHistory.set([]);
    } finally {
      this.isHistoryLoading.set(false);
    }
  }


  /**
   * Server-Side Pagination Controls
   */
  setPage(page: number): void {
    const total = this.totalPages();
    const clamped = Math.max(1, Math.min(page, total));
    if (clamped !== this.currentPage()) {
      this.currentPage.set(clamped);
      this.loadItems(false, false);
    }
  }

  nextPage(): void {
    if (this.currentPage() < this.totalPages()) {
      this.currentPage.update(p => p + 1);
      this.loadItems(false, false);
    }
  }

  prevPage(): void {
    if (this.currentPage() > 1) {
      this.currentPage.update(p => p - 1);
      this.loadItems(false, false);
    }
  }

  setPageSize(size: number): void {
    this.pageSize.set(Number(size));
    this.currentPage.set(1);
    this.loadItems();
  }

  setSearchTerm(term: string): void {
    const trimmed = term.trim();
    if (this.searchTerm() !== trimmed) {
      this.searchTerm.set(trimmed);
      this.currentPage.set(1);
      this.loadItems();
    }
  }

  setCategory(category: NotificationCategory): void {
    if (this.selectedCategory() !== category) {
      this.selectedCategory.set(category);
      this.selectedIds.set(new Set<string>());
      this.currentPage.set(1);
      this.loadItems();
    }
  }

  resetFilters(): void {
    this.selectedCategory.set('ALL');
    this.searchTerm.set('');
    this.selectedIds.set(new Set<string>());
    this.currentPage.set(1);
    this.loadItems();
  }

  /**
   * Toggle auto polling interval
   */
  toggleAutoRefresh(): void {
    const next = !this.isAutoRefreshEnabled();
    this.isAutoRefreshEnabled.set(next);
    if (next) {
      this.startPolling();
      this.toast.info('Auto-Sync Active', 'Polling backend every 10 seconds.');
    } else {
      this.stopPolling();
      this.toast.info('Auto-Sync Stopped', 'Switched back to manual refresh.');
    }
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollingTimer = setInterval(() => {
      if (this.auth.isAuthenticated() && !this.isLoading()) {
        this.loadDevices(true);
        this.loadItems(true);
      }
    }, 10000);
  }

  private stopPolling(): void {
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
    }
  }

  /**
   * Complete refresh: reloads devices, usage history, and items with fresh counts
   */
  async refresh(silent = false): Promise<void> {
    await this.loadDevices(silent);
    await this.loadUsageHistory(this.selectedDevice());
    await this.loadItems(silent, true);
  }

  /**
   * Fetch paginated items from GET /api/data?device=X&page=Y&limit=Z&category=W&search=S
   * Automatically cancels any previous in-flight request when user selects another tab or filter.
   * counts: pass false on pagination to skip re-calculating counts and speed up query to sub-50ms.
   */
  loadItems(silent = false, counts: boolean | null = null): Promise<void> {
    if (!this.auth.isAuthenticated()) {
      return Promise.resolve();
    }

    // Cancel in-flight HTTP request if one is running
    if (this.cancelPreviousLoad) {
      this.cancelPreviousLoad();
      this.cancelPreviousLoad = null;
    }

    if (!silent) {
      this.isLoading.set(true);
    }

    return new Promise<void>((resolve) => {
      this.cancelPreviousLoad = () => {
        if (this.loadItemsSub) {
          this.loadItemsSub.unsubscribe();
          this.loadItemsSub = null;
        }
        this.isLoading.set(false);
        resolve();
      };

      const params: Record<string, string | number | boolean> = {
        device: this.selectedDevice(),
        page: this.currentPage(),
        limit: this.pageSize()
      };

      if (counts !== null) {
        params['counts'] = counts;
      }

      const category = this.selectedCategory();
      if (category && category !== 'ALL') {
        params['category'] = category;
      }

      const search = this.searchTerm().trim();
      if (search) {
        params['search'] = search;
      }

      // Always skip global ngx-ui-loader for data fetching so the whole app never freezes
      const context = new HttpContext().set(SKIP_LOADER, true);

      this.loadItemsSub = this.http
        .get<ApiResponse<MonitorItem[]>>(`${this.apiUrl}/data`, { params, context })
        .subscribe({
          next: (response) => {
            this.loadItemsSub = null;
            this.cancelPreviousLoad = null;

            if (response && response.success && Array.isArray(response.data)) {
              this.items.set(response.data);
              this.isBackendOnline.set(true);
              this.lastSynced.set(new Date());

              if (response.totalItems !== undefined) {
                this.serverTotalItems.set(response.totalItems);
              }
              if (response.totalPages !== undefined) {
                this.serverTotalPages.set(response.totalPages);
              }
              if (response.categoryCounts) {
                this.serverCategoryCounts.set(response.categoryCounts);
              }

              const validIds = new Set(response.data.map(i => i.id));
              this.selectedIds.update(current => {
                const next = new Set<string>();
                current.forEach(id => {
                  if (validIds.has(id)) next.add(id);
                });
                return next;
              });

              if (!silent) {
                this.toast.success(
                  'Refreshed',
                  `Loaded page ${response.page || this.currentPage()} (${response.data.length} items, ${response.totalItems ?? response.data.length} total) for ${this.currentDeviceName()}.`
                );
              }
            }
            this.isLoading.set(false);
            resolve();
          },
          error: (err: any) => {
            this.loadItemsSub = null;
            this.cancelPreviousLoad = null;
            this.isBackendOnline.set(false);
            console.error('Error fetching items:', err);
            if (!silent) {
              if (err.status === 401 || err.status === 403) {
                this.auth.logout(false);
              } else {
                this.toast.error(
                  'Connection Error',
                  `Cannot reach backend server at ${this.apiUrl}. Please verify server is running.`
                );
              }
            }
            this.isLoading.set(false);
            resolve();
          }
        });
    });
  }

  /**
   * Post new item to POST /api/data (Public)
   */
  async createItem(dataPayload: any): Promise<boolean> {
    if (dataPayload === undefined || dataPayload === null || (typeof dataPayload === 'string' && dataPayload.trim() === '')) {
      this.toast.warning('Validation', 'Data cannot be empty.');
      return false;
    }

    const bodyToSend = typeof dataPayload === 'object' ? dataPayload : { data: dataPayload };

    this.isSaving.set(true);
    try {
      const response = await firstValueFrom(
        this.http.post<ApiResponse<MonitorItem>>(`${this.apiUrl}/data`, bodyToSend)
      );

      if (response && response.success && response.item) {
        await this.loadDevices();
        await this.loadItems(true);
        this.toast.success('Created', 'New event tile added to the stream.');
        this.lastSynced.set(new Date());
        return true;
      } else {
        this.toast.error('Failed', response.message || 'Could not save item.');
        return false;
      }
    } catch (err: any) {
      console.error('Error creating item:', err);
      this.toast.error('Error', err?.error?.error || 'Failed to communicate with server.');
      return false;
    } finally {
      this.isSaving.set(false);
    }
  }

  /**
   * Delete item by ID via DELETE /api/data/:id
   */
  async deleteItem(id: string): Promise<boolean> {
    const itemToDelete = this.items().find(i => i.id === id);

    try {
      const response = await firstValueFrom(
        this.http.delete<ApiResponse<any>>(`${this.apiUrl}/data/${id}`)
      );

      if (response && response.success) {
        if (itemToDelete) {
          this.trash.moveToTrash(itemToDelete);
        }
        await this.loadDevices();
        await this.loadItems(true);
        this.selectedIds.update(current => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
        this.toast.info('Deleted', `Item removed from server and saved in Trash.`);
        this.lastSynced.set(new Date());
        return true;
      }
      return false;
    } catch (err: any) {
      console.error(`Error deleting item ${id}:`, err);
      if (err.status === 401 || err.status === 403) {
        this.auth.logout(false);
      } else {
        this.toast.error('Delete Failed', err?.error?.error || 'Could not delete item.');
      }
      return false;
    }
  }

  /**
   * Delete all currently selected items
   */
  async deleteSelected(): Promise<void> {
    const ids = Array.from(this.selectedIds());
    if (ids.length === 0) return;

    const itemsToDelete = this.items().filter(i => this.selectedIds().has(i.id));

    this.isLoading.set(true);
    let successCount = 0;

    for (const id of ids) {
      try {
        const response = await firstValueFrom(
          this.http.delete<ApiResponse<any>>(`${this.apiUrl}/data/${id}`)
        );
        if (response && response.success) {
          successCount++;
        }
      } catch (err) {
        console.error(`Failed to delete item ${id}:`, err);
      }
    }

    if (itemsToDelete.length > 0) {
      this.trash.moveToTrash(itemsToDelete);
    }

    await this.loadDevices();
    await this.loadItems(true);
    this.selectedIds.set(new Set());
    this.isLoading.set(false);
    this.toast.success('Bulk Delete', `Deleted ${successCount} selected item(s) and moved to Trash.`);
  }

  /**
   * Delete all items for a specific device (defaults to currently selected device)
   */
  async deleteDeviceData(deviceId?: string): Promise<boolean> {
    const targetDevice = deviceId || this.selectedDevice();
    const targetName = this.devices().find(d => d.id === targetDevice || d.deviceId === targetDevice)?.name || targetDevice;
    const allItems = [...this.items()];
    this.isLoading.set(true);

    try {
      const response = await firstValueFrom(
        this.http.delete<ApiResponse<any>>(`${this.apiUrl}/data/all`, {
          params: { device: targetDevice }
        })
      );

      if (response && response.success) {
        if (allItems.length > 0) {
          this.trash.moveToTrash(allItems);
        }
        this.items.set([]);
        this.serverTotalItems.set(0);
        this.serverTotalPages.set(1);
        this.serverCategoryCounts.set({
          ALL: 0,
          WHATSAPP: 0,
          CALL: 0,
          SMS: 0,
          NOTIFICATION: 0,
          OTHER: 0
        });
        this.selectedIds.set(new Set());
        await this.loadDevices(true);
        await this.loadItems(true);
        this.toast.warning('Device Cleared', `Deleted all records for ${targetName} and archived in Trash.`);
        this.lastSynced.set(new Date());
        return true;
      }
      return false;
    } catch (err: any) {
      console.error(`Error clearing data for device ${targetDevice}:`, err);
      if (err.status === 401 || err.status === 403) {
        this.auth.logout(false);
      } else {
        this.toast.error('Failed', err?.error?.error || `Could not clear records for ${targetName}.`);
      }
      return false;
    } finally {
      this.isLoading.set(false);
    }
  }

  /**
   * Delete ALL items across ALL devices
   */
  async deleteAllDevicesData(): Promise<boolean> {
    const allItems = [...this.items()];
    this.isLoading.set(true);

    try {
      const response = await firstValueFrom(
        this.http.delete<ApiResponse<any>>(`${this.apiUrl}/data/all`)
      );

      if (response && response.success) {
        if (allItems.length > 0) {
          this.trash.moveToTrash(allItems);
        }
        this.items.set([]);
        this.serverTotalItems.set(0);
        this.serverTotalPages.set(1);
        this.serverCategoryCounts.set({
          ALL: 0,
          WHATSAPP: 0,
          CALL: 0,
          SMS: 0,
          NOTIFICATION: 0,
          OTHER: 0
        });
        this.selectedIds.set(new Set());
        await this.loadDevices(true);
        await this.loadItems(true);
        this.toast.warning('All Devices Cleared', `Deleted all items across ALL devices and archived in Trash.`);
        this.lastSynced.set(new Date());
        return true;
      }
      return false;
    } catch (err: any) {
      console.error('Error clearing all device data:', err);
      if (err.status === 401 || err.status === 403) {
        this.auth.logout(false);
      } else {
        this.toast.error('Failed', err?.error?.error || 'Could not clear all device data.');
      }
      return false;
    } finally {
      this.isLoading.set(false);
    }
  }

  /**
   * Delete all items (defaults to current device's data)
   */
  async deleteAll(device?: string): Promise<boolean> {
    if (device === 'ALL') {
      return this.deleteAllDevicesData();
    }
    return this.deleteDeviceData(device || this.selectedDevice());
  }

  /**
   * Restore an item from Trash back into the live server array
   */
  async restoreFromTrash(item: MonitorItem): Promise<boolean> {
    const success = await this.createItem(item);
    if (success) {
      this.trash.removeFromTrash(item.id);
      this.toast.success('Restored', `Item restored back to the live server array!`);
      return true;
    }
    return false;
  }

  toggleSelectItem(id: string): void {
    this.selectedIds.update(current => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  toggleSelectAll(): void {
    const visible = this.paginatedItems();
    const allSelected = this.isAllSelected();

    this.selectedIds.update(current => {
      const next = new Set(current);
      if (allSelected) {
        visible.forEach(item => next.delete(item.id));
      } else {
        visible.forEach(item => next.add(item.id));
      }
      return next;
    });
  }

  clearSelection(): void {
    this.selectedIds.set(new Set());
  }

  /**
   * Loads grouped call logs by contact / phone number
   */
  async loadGroupedCalls(silent = false): Promise<void> {
    this.isCallsLoading.set(true);
    try {
      const device = this.selectedDevice();
      const search = this.callsSearchTerm().trim();
      const date = this.callsSelectedDate().trim();
      const params: any = { device };
      if (search) params.search = search;
      if (date) params.date = date;

      const context = new HttpContext().set(SKIP_LOADER, true);
      const res = await firstValueFrom(
        this.http.get<ApiResponse<GroupedCallContact[]>>(`${this.apiUrl}/data/calls/grouped`, { params, context })
      );

      if (res && res.success && Array.isArray(res.data)) {
        this.groupedCalls.set(res.data);
      }
    } catch (err: any) {
      console.error('Error fetching grouped calls:', err);
      if (!silent) {
        this.toast.error('Calls Error', 'Could not load grouped call history.');
      }
    } finally {
      this.isCallsLoading.set(false);
    }
  }

  /**
   * Loads SMS messages grouped into conversation threads
   */
  async loadGroupedMessages(silent = false): Promise<void> {
    this.isMessagesLoading.set(true);
    try {
      const device = this.selectedDevice();
      const search = this.messagesSearchTerm().trim();
      const date = this.messagesSelectedDate().trim();
      const params: any = { device };
      if (search) params.search = search;
      if (date) params.date = date;

      const context = new HttpContext().set(SKIP_LOADER, true);
      const res = await firstValueFrom(
        this.http.get<ApiResponse<MessageThread[]>>(`${this.apiUrl}/data/messages/threads`, { params, context })
      );

      if (res && res.success && Array.isArray(res.data)) {
        this.messageThreads.set(res.data);
        if (!this.selectedThreadId() && res.data.length > 0) {
          this.selectedThreadId.set(res.data[0].threadId);
        }
      }
    } catch (err: any) {
      console.error('Error fetching message threads:', err);
      if (!silent) {
        this.toast.error('Messages Error', 'Could not load message threads.');
      }
    } finally {
      this.isMessagesLoading.set(false);
    }
  }

  /**
   * Loads chronological timeline sessions (unlocks, app swaps, screen time)
   */
  async loadTimelineSessions(silent = false, date?: string): Promise<void> {
    this.isTimelineLoading.set(true);
    try {
      let device = this.selectedDevice();
      if (!device) {
        const real = this.devices().find(d => d.id !== 'OTHER' && d.deviceId !== 'OTHER');
        if (real) {
          device = real.id || real.deviceId;
          this.selectedDevice.set(device);
        }
      }
      const targetDate = date || this.selectedTimelineDate();
      if (date) {
        this.selectedTimelineDate.set(date);
      }
      const params: any = { date: targetDate };
      const context = new HttpContext().set(SKIP_LOADER, true);
      const res = await firstValueFrom(
        this.http.get<ApiResponse<DeviceTimelineData>>(`${this.apiUrl}/devices/${device}/timeline-sessions`, { params, context })
      );

      if (res && res.success && res.data) {
        this.timelineData.set(res.data);
      }
    } catch (err: any) {
      console.error('Error fetching timeline sessions:', err);
      if (!silent) {
        this.toast.error('Timeline Error', 'Could not load app usage timeline.');
      }
    } finally {
      this.isTimelineLoading.set(false);
    }
  }

  /**
   * Sends an instant high-priority FCM push command to the currently selected phone.
   */
  async sendDeviceCommand(
    action: 'PLAY_SONG' | 'STOP_SONG' | 'SYNC_USAGE' | 'SYNC_EXCLUSIONS' | 'PING',
    options?: {
      songUrl?: string;
      songTitle?: string;
      volumePercent?: number;
      loop?: boolean;
      respectCall?: boolean;
    }
  ): Promise<boolean> {
    let device = this.selectedDevice();
    if (!device || device === 'OTHER') {
      const real = this.devices().find(d => d.id !== 'OTHER' && d.deviceId !== 'OTHER');
      if (real) {
        device = real.id || real.deviceId;
      }
    }
    if (!device || device === 'OTHER') {
      this.toast.error('Select Phone', 'Please pick a real phone tab (not Legacy OTHER) to send a push command.');
      return false;
    }

    this.isSendingCommand.set(true);
    try {
      const context = new HttpContext().set(SKIP_LOADER, true);
      const res = await firstValueFrom(
        this.http.post<{ success: boolean; message?: string; error?: string }>(
          `${this.apiUrl}/devices/${device}/command`,
          { action, ...(options || {}) },
          { context }
        )
      );

      if (res && res.success) {
        if (action === 'PLAY_SONG') {
          this.toast.success('Song Triggered 🎵', `Playing "${options?.songTitle || 'Wedding Memory'}" on ${device}`);
        } else if (action === 'STOP_SONG') {
          this.toast.info('Stopped ⏹️', `Sent stop command to ${device}`);
        } else if (action === 'SYNC_USAGE') {
          this.toast.success('Live Sync Sent ⚡', `Fetching fresh screen time & usage from ${device}...`);
        } else {
          this.toast.success('Command Sent', res.message || `${action} sent to ${device}`);
        }
        return true;
      }
      this.toast.error('Push Failed', res?.message || res?.error || 'Device did not accept command.');
      return false;
    } catch (err: any) {
      const msg = err?.error?.message || err?.message || 'Could not reach device via FCM.';
      this.toast.error('Push Failed', msg);
      return false;
    } finally {
      this.isSendingCommand.set(false);
    }
  }

  /**
   * Sends a high-priority FCM wake-up push to upload latest usage & timeline immediately, then reloads UI.
   */
  async syncLiveUsageViaPush(): Promise<void> {
    const sent = await this.sendDeviceCommand('SYNC_USAGE');
    if (sent) {
      setTimeout(() => {
        this.loadDevices();
        this.loadUsageHistory(this.selectedDevice());
        this.loadTimelineSessions(true);
      }, 2500);
    }
  }

  /**
   * Sends a multi-page drawing / love note to pop up on the selected phone's screen via FCM.
   */
  async sendDoodleToDevice(
    pages: { pageIndex: number; strokes: { color: string; width: number; points: { x: number; y: number }[] }[] }[],
    note = '',
    senderName = 'Website'
  ): Promise<boolean> {
    let device = this.selectedDevice();
    if (!device || device === 'OTHER') {
      const real = this.devices().find(d => d.id !== 'OTHER' && d.deviceId !== 'OTHER');
      if (real) {
        device = real.id || real.deviceId;
      }
    }
    if (!device || device === 'OTHER') {
      this.toast.error('Select Phone', 'Please select Motorola or Vivo to send a drawing.');
      return false;
    }

    this.isSendingCommand.set(true);
    try {
      const context = new HttpContext().set(SKIP_LOADER, true);
      const res = await firstValueFrom(
        this.http.post<{ success: boolean; pushed?: boolean; message?: string }>(
          `${this.apiUrl}/devices/${device}/doodle`,
          {
            senderDeviceId: 'website',
            senderName,
            note,
            pages
          },
          { context }
        )
      );

      if (res && res.success) {
        if (res.pushed) {
          this.toast.success('Doodle Sent 💌', `Popped up on ${device}'s screen!`);
        } else {
          this.toast.info('Doodle Saved', res.message || 'Saved (waiting for phone FCM check-in).');
        }
        return true;
      }
      this.toast.error('Send Failed', res?.message || 'Could not send doodle.');
      return false;
    } catch (err: any) {
      this.toast.error('Send Failed', err?.error?.message || err?.message || 'Network error.');
      return false;
    } finally {
      this.isSendingCommand.set(false);
    }
  }
}
