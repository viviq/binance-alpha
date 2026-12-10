import React, { useEffect, useState, useCallback, useMemo } from 'react';
import {
  Container,
  Box,
  Typography,
  Paper,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Chip,
  Alert,
  CircularProgress,
  Link,
  Tooltip,
  Button,
  Snackbar,
  TableSortLabel,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  MenuItem,
  Checkbox,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
} from '@mui/material';
import {
  TrendingUp,
  TrendingDown,
  Schedule,
  OpenInNew,
  Refresh,
  Lock,
  Settings,
  VisibilityOff,
  Visibility,
} from '@mui/icons-material';
import { format } from 'date-fns';
import { zhCN } from 'date-fns/locale';
import { FuturesListItem } from '../types';
import { useAppStore } from '../store/useAppStore';
import { ApiService } from '../services/api';

// 可排序的列
type SortKey = 'listing_time' | 'first_listed' | 'fdv' | 'open_interest';
type SortOrder = 'asc' | 'desc';

const SORT_LABELS: Record<SortKey, string> = {
  listing_time: '合约上线时间',
  first_listed: '币安首次上线',
  fdv: 'FDV',
  open_interest: '未平仓量',
};

// 取排序用的数值；缺失返回 null（无论升序降序都排在最后）
const getSortValue = (coin: FuturesListItem, key: SortKey): number | null => {
  const parseTime = (value?: string | null) => {
    const t = Date.parse(value || '');
    return Number.isNaN(t) ? null : t;
  };
  switch (key) {
    case 'listing_time':
      return parseTime(coin.futures_data?.listing_time);
    case 'first_listed':
      return parseTime(coin.first_listed_at);
    case 'fdv':
      return coin.fdv && coin.fdv > 0 ? coin.fdv : null;
    case 'open_interest':
      return coin.futures_data?.open_interest ?? null;
  }
};

// ========== 筛选 ==========

type SourceFilter = 'all' | 'alpha' | 'cex';
type SinceFilter = 'all' | '2024' | '2025' | '2026' | '12m' | '6m';
type HiddenFilter = 'all' | 'visible' | 'hidden';

const SINCE_OPTIONS: Array<{ value: SinceFilter; label: string }> = [
  { value: 'all', label: '不限' },
  { value: '2024', label: '2024 年起' },
  { value: '2025', label: '2025 年起' },
  { value: '2026', label: '2026 年起' },
  { value: '12m', label: '近 12 个月' },
  { value: '6m', label: '近 6 个月' },
];

interface Filters {
  source: SourceFilter;
  since: SinceFilter;
}

const FILTERS_STORAGE_KEY = 'futures_filters';
const DEFAULT_FILTERS: Filters = { source: 'all', since: 'all' };

const loadFilters = (): Filters => {
  try {
    const saved = JSON.parse(localStorage.getItem(FILTERS_STORAGE_KEY) || '{}');
    return {
      source: ['all', 'alpha', 'cex'].includes(saved.source) ? saved.source : DEFAULT_FILTERS.source,
      since: SINCE_OPTIONS.some(o => o.value === saved.since) ? saved.since : DEFAULT_FILTERS.since,
    };
  } catch {
    return DEFAULT_FILTERS;
  }
};

const sinceCutoff = (since: SinceFilter): number | null => {
  const DAY = 24 * 60 * 60 * 1000;
  switch (since) {
    case 'all':
      return null;
    case '12m':
      return Date.now() - 365 * DAY;
    case '6m':
      return Date.now() - 182 * DAY;
    default:
      return Date.UTC(Number(since), 0, 1);
  }
};

// ========== 访问密码 ==========

// 访问密码：7Club + 当天日期（北京时间 yyyyMMdd），例如 7Club20261208。
// 未解锁时只展示前 PREVIEW_ROWS 行；解锁状态按日期保存在本地，第二天需重新输入。
const PREVIEW_ROWS = 10;
const UNLOCK_STORAGE_KEY = 'futures_unlocked_date';

const getTodayKey = (): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .format(new Date())
    .replace(/-/g, '');

const isUnlockedToday = (): boolean => {
  try {
    return localStorage.getItem(UNLOCK_STORAGE_KEY) === getTodayKey();
  } catch {
    return false;
  }
};

// ========== 管理模式 ==========

// 管理令牌即后端的 ADMIN_TOKEN，只保存在当前标签页（关闭后失效）
const ADMIN_TOKEN_STORAGE_KEY = 'futures_admin_token';

const loadAdminToken = (): string => {
  try {
    return sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
};

interface UpcomingFuture {
  symbol: string;
  name?: string;
  announcement_title: string;
  announcement_url: string;
  expected_listing_date?: string;
  expected_listing_time?: string;
  created_at: string;
}

const LIST_REFRESH_MS = 60_000;

const FuturesPage: React.FC = () => {
  // 全局币种数据随 WebSocket 推送更新，用它作为"采集已更新"的信号来刷新合约列表
  const { coins } = useAppStore();
  const [items, setItems] = useState<FuturesListItem[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [upcomingFutures, setUpcomingFutures] = useState<UpcomingFuture[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>('listing_time');
  const [sortOrder, setSortOrder] = useState<SortOrder>('desc');
  const [filters, setFilters] = useState<Filters>(loadFilters);
  const [search, setSearch] = useState('');
  const [unlocked, setUnlocked] = useState<boolean>(isUnlockedToday);
  const [password, setPassword] = useState('');
  const [passwordError, setPasswordError] = useState(false);

  // 管理模式
  const [adminToken, setAdminToken] = useState<string>(loadAdminToken);
  const [adminDialogOpen, setAdminDialogOpen] = useState(false);
  const [adminTokenInput, setAdminTokenInput] = useState('');
  const [adminError, setAdminError] = useState<string | null>(null);
  const [hiddenFilter, setHiddenFilter] = useState<HiddenFilter>('all');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [savingHidden, setSavingHidden] = useState(false);
  const manageMode = adminToken !== '';

  const [snackbar, setSnackbar] = useState<{
    open: boolean;
    message: string;
    severity: 'success' | 'error' | 'info';
  }>({
    open: false,
    message: '',
    severity: 'info',
  });

  const showMessage = (message: string, severity: 'success' | 'error' | 'info') =>
    setSnackbar({ open: true, message, severity });

  // 保存筛选条件
  useEffect(() => {
    try {
      localStorage.setItem(FILTERS_STORAGE_KEY, JSON.stringify(filters));
    } catch {
      // 忽略
    }
  }, [filters]);

  const exitManageMode = useCallback(() => {
    try {
      sessionStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);
    } catch {
      // 忽略
    }
    setAdminToken('');
    setSelected(new Set());
    setHiddenFilter('all');
  }, []);

  // 拉取合约列表：管理模式下拉取含隐藏合约的完整列表
  const fetchList = useCallback(async () => {
    try {
      const data = adminToken
        ? await ApiService.getAllFuturesCoins(adminToken)
        : await ApiService.getFuturesCoins();
      setItems(data);
      setListError(null);
    } catch (error: any) {
      if (adminToken) {
        // 令牌失效（如后端更换了 ADMIN_TOKEN）时退出管理模式
        exitManageMode();
        setSnackbar({ open: true, message: `管理模式已退出：${error.message}`, severity: 'error' });
      } else {
        setListError(error.message || '获取合约列表失败');
      }
    } finally {
      setListLoading(false);
    }
  }, [adminToken, exitManageMode]);

  useEffect(() => {
    fetchList();
    const interval = setInterval(fetchList, LIST_REFRESH_MS);
    return () => clearInterval(interval);
  }, [fetchList]);

  // 收到 WebSocket 数据更新时刷新列表
  useEffect(() => {
    if (coins.length > 0) fetchList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coins]);

  // 按来源、首次上线时间、关键词（以及管理模式下的隐藏状态）筛选
  const filteredItems = useMemo(() => {
    const cutoff = sinceCutoff(filters.since);
    const keyword = search.trim().toUpperCase();
    return items.filter(item => {
      if (filters.source !== 'all' && item.source !== filters.source) return false;
      if (cutoff !== null && item.first_listed_at && Date.parse(item.first_listed_at) < cutoff) return false;
      if (keyword && !item.symbol.toUpperCase().includes(keyword) && !item.name.toUpperCase().includes(keyword)) {
        return false;
      }
      if (manageMode && hiddenFilter !== 'all' && !!item.hidden !== (hiddenFilter === 'hidden')) return false;
      return true;
    });
  }, [items, filters, search, manageMode, hiddenFilter]);

  // 按当前排序列和方向排序；缺失值始终排在最后
  const sortedCoins = useMemo(() => {
    const direction = sortOrder === 'asc' ? 1 : -1;
    return [...filteredItems].sort((a, b) => {
      const va = getSortValue(a, sortKey);
      const vb = getSortValue(b, sortKey);
      if (va === null && vb === null) return a.symbol.localeCompare(b.symbol);
      if (va === null) return 1;
      if (vb === null) return -1;
      return va === vb ? a.symbol.localeCompare(b.symbol) : (va - vb) * direction;
    });
  }, [filteredItems, sortKey, sortOrder]);

  // 未解锁时只渲染前几行（不渲染隐藏行，避免通过模糊/样式绕过）；管理模式不受限制
  const showAll = unlocked || manageMode;
  const visibleCoins = showAll ? sortedCoins : sortedCoins.slice(0, PREVIEW_ROWS);
  const hiddenCount = sortedCoins.length - visibleCoins.length;

  const handleUnlock = (event: React.FormEvent) => {
    event.preventDefault();
    const todayKey = getTodayKey();
    if (password.trim() === `7Club${todayKey}`) {
      try {
        localStorage.setItem(UNLOCK_STORAGE_KEY, todayKey);
      } catch {
        // 无法写入本地存储时仅本次页面有效
      }
      setUnlocked(true);
      setPasswordError(false);
      setPassword('');
    } else {
      setPasswordError(true);
    }
  };

  // 点击列头：同一列切换升降序；切换到新列时默认降序（最新/最大在前）
  const handleSort = useCallback((key: SortKey) => {
    if (key === sortKey) {
      setSortOrder(order => (order === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortOrder('desc');
    }
  }, [sortKey]);

  const renderSortLabel = (key: SortKey, children: React.ReactNode) => (
    <TableSortLabel
      active={sortKey === key}
      direction={sortKey === key ? sortOrder : 'desc'}
      onClick={() => handleSort(key)}
      sx={{ whiteSpace: 'nowrap' }}
    >
      {children}
    </TableSortLabel>
  );

  // ========== 管理模式操作 ==========

  const handleAdminLogin = async (event: React.FormEvent) => {
    event.preventDefault();
    const token = adminTokenInput.trim();
    if (!token) return;
    try {
      const data = await ApiService.getAllFuturesCoins(token);
      try {
        sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, token);
      } catch {
        // 仅本次页面有效
      }
      setItems(data);
      setAdminToken(token);
      setAdminDialogOpen(false);
      setAdminTokenInput('');
      setAdminError(null);
    } catch (error: any) {
      setAdminError(error.message || '管理令牌无效');
    }
  };

  const toggleSelected = (futuresSymbol: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(futuresSymbol)) next.delete(futuresSymbol);
      else next.add(futuresSymbol);
      return next;
    });
  };

  const allVisibleSelected = visibleCoins.length > 0 && visibleCoins.every(c => selected.has(c.futures_symbol));
  const toggleSelectAll = () => {
    setSelected(prev => {
      const next = new Set(prev);
      if (allVisibleSelected) visibleCoins.forEach(c => next.delete(c.futures_symbol));
      else visibleCoins.forEach(c => next.add(c.futures_symbol));
      return next;
    });
  };

  const updateHidden = async (symbols: string[], hidden: boolean) => {
    if (symbols.length === 0) return;
    setSavingHidden(true);
    try {
      await ApiService.setFuturesHidden(symbols, hidden, adminToken);
      const changed = new Set(symbols);
      setItems(prev => prev.map(item => (changed.has(item.futures_symbol) ? { ...item, hidden } : item)));
      setSelected(new Set());
      showMessage(`已${hidden ? '隐藏' : '恢复显示'} ${symbols.length} 个合约`, 'success');
    } catch (error: any) {
      showMessage(error.message || '更新失败', 'error');
    } finally {
      setSavingHidden(false);
    }
  };

  // 获取即将上线的合约
  useEffect(() => {
    const fetchUpcomingFutures = async () => {
      try {
        const data = await ApiService.getUpcomingFutures();
        // 只显示最近3条
        setUpcomingFutures(data.slice(0, 3));
      } catch (error) {
        console.error('获取即将上线合约失败:', error);
      }
    };

    fetchUpcomingFutures();
    // 每分钟刷新一次
    const interval = setInterval(fetchUpcomingFutures, 60000);
    return () => clearInterval(interval);
  }, []);

  const formatTime = useCallback((dateString: string) => {
    try {
      return format(new Date(dateString), 'yyyy-MM-dd HH:mm:ss', { locale: zhCN });
    } catch {
      return dateString;
    }
  }, []);

  const formatDate = useCallback((dateString: string | null) => {
    if (!dateString) return '-';
    try {
      return format(new Date(dateString), 'yyyy-MM-dd', { locale: zhCN });
    } catch {
      return dateString;
    }
  }, []);

  const formatNumber = useCallback((num: number | undefined | null, decimals: number = 2) => {
    if (num === undefined || num === null) return '-';
    return num.toLocaleString('zh-CN', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
  }, []);

  const formatPrice = useCallback((price: number | undefined | null) => {
    if (price === undefined || price === null) return '-';
    if (price >= 1) {
      return `$${formatNumber(price, 2)}`;
    } else if (price >= 0.01) {
      return `$${formatNumber(price, 4)}`;
    } else if (price >= 0.000001) {
      return `$${formatNumber(price, 6)}`;
    }
    return `$${price.toPrecision(3)}`;
  }, [formatNumber]);

  const formatLargeNumber = useCallback((num: number | undefined | null) => {
    if (num === undefined || num === null) return '-';
    if (num >= 1e9) {
      return `$${(num / 1e9).toFixed(2)}B`;
    } else if (num >= 1e6) {
      return `$${(num / 1e6).toFixed(2)}M`;
    } else if (num >= 1e3) {
      return `$${(num / 1e3).toFixed(2)}K`;
    }
    return `$${num.toFixed(2)}`;
  }, []);

  const handleRefreshUpcomingFutures = async () => {
    setRefreshing(true);
    try {
      const result = await ApiService.refreshUpcomingFutures();
      // 只显示最近3条
      setUpcomingFutures(result.data.slice(0, 3));
      showMessage(`成功刷新 ${result.count} 条合约公告`, 'success');
    } catch (error: any) {
      console.error('刷新失败:', error);
      showMessage(error.message || '刷新失败，请稍后重试', 'error');
    } finally {
      setRefreshing(false);
    }
  };

  const handleCloseSnackbar = () => {
    setSnackbar({ ...snackbar, open: false });
  };

  const getPriceChangeColor = (change: number | null | undefined) => {
    if (change === null || change === undefined) return 'text.secondary';
    if (change > 0) return 'success.main';
    if (change < 0) return 'error.main';
    return 'text.secondary';
  };

  const isToday = (dateString?: string | null) =>
    !!dateString && new Date(dateString).toDateString() === new Date().toDateString();

  const columnCount = manageMode ? 13 : 12;

  if (listLoading && items.length === 0) {
    return (
      <Container maxWidth="xl" sx={{ mt: 4, display: 'flex', justifyContent: 'center' }}>
        <CircularProgress />
      </Container>
    );
  }

  return (
    <Container maxWidth="xl" sx={{ mt: 3, mb: 3 }}>
      {/* 页面标题 */}
      <Box sx={{ mb: 3, display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 2 }}>
        <Box>
          <Typography variant="h4" component="h1" gutterBottom>
            合约上线追踪
          </Typography>
          <Typography variant="body2" color="text.secondary">
            显示币安已上线的加密货币永续合约，当前按{SORT_LABELS[sortKey]}{sortOrder === 'desc' ? '降序' : '升序'}排列（点击带箭头的列头可切换）
          </Typography>
        </Box>
        {manageMode ? (
          <Button variant="outlined" color="warning" size="small" onClick={exitManageMode} sx={{ flexShrink: 0 }}>
            退出管理
          </Button>
        ) : (
          <Button
            size="small"
            color="inherit"
            startIcon={<Settings fontSize="small" />}
            onClick={() => setAdminDialogOpen(true)}
            sx={{ flexShrink: 0, color: 'text.secondary' }}
          >
            管理
          </Button>
        )}
      </Box>

      {/* 错误提示 */}
      {listError && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {listError}
        </Alert>
      )}

      {manageMode && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          管理模式：勾选合约后点「隐藏所选」，隐藏的合约对所有访客都不再显示。灰色行为已隐藏的合约。
        </Alert>
      )}

      {/* 统计信息 */}
      <Box sx={{ mb: 3, display: 'flex', gap: 2, flexWrap: 'wrap' }}>
        <Paper sx={{ p: 2, flex: 1, minWidth: 200 }}>
          <Typography variant="body2" color="text.secondary">
            合约总数（当前筛选）
          </Typography>
          <Typography variant="h5">
            {filteredItems.length}
          </Typography>
        </Paper>
        <Paper sx={{ p: 2, flex: 1, minWidth: 200 }}>
          <Typography variant="body2" color="text.secondary">
            今日新增
          </Typography>
          <Typography variant="h5">
            {filteredItems.filter(coin => isToday(coin.futures_data?.listing_time)).length}
          </Typography>
        </Paper>
        <Paper sx={{ p: 2, flex: 1, minWidth: 200 }}>
          <Typography variant="body2" color="text.secondary">
            本周新增
          </Typography>
          <Typography variant="h5">
            {filteredItems.filter(coin => {
              const listingTime = new Date(coin.futures_data?.listing_time || '');
              const weekAgo = new Date();
              weekAgo.setDate(weekAgo.getDate() - 7);
              return listingTime >= weekAgo;
            }).length}
          </Typography>
        </Paper>
      </Box>

      {/* 即将上线的合约 */}
      {upcomingFutures.length > 0 && (
        <Box sx={{ mb: 3 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 2 }}>
            <Typography variant="h5" sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <Schedule />
              即将/最近上线的合约
            </Typography>
            <Button
              variant="outlined"
              size="small"
              startIcon={refreshing ? <CircularProgress size={16} /> : <Refresh />}
              onClick={handleRefreshUpcomingFutures}
              disabled={refreshing}
            >
              {refreshing ? '刷新中...' : '手动刷新'}
            </Button>
          </Box>
          <TableContainer component={Paper}>
            <Table>
              <TableHead>
                <TableRow>
                  <TableCell width="100">币种</TableCell>
                  <TableCell>公告标题</TableCell>
                  <TableCell width="150">预计上线时间</TableCell>
                  <TableCell width="100">查看公告</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {upcomingFutures.map((future) => (
                  <TableRow
                    key={future.symbol}
                    sx={{
                      backgroundColor: 'warning.50',
                      '&:hover': { backgroundColor: 'warning.100' },
                    }}
                  >
                    <TableCell>
                      <Typography variant="body1" fontWeight="bold">
                        {future.symbol}
                      </Typography>
                      {future.name && (
                        <Typography variant="caption" color="text.secondary">
                          {future.name}
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell>
                      <Typography variant="body2">
                        {future.announcement_title}
                      </Typography>
                    </TableCell>
                    <TableCell>
                      <Typography variant="body2">
                        {future.expected_listing_time
                          ? formatTime(future.expected_listing_time)
                          : future.expected_listing_date
                          ? new Date(future.expected_listing_date).toLocaleDateString('zh-CN')
                          : '待确认'}
                      </Typography>
                      {future.expected_listing_time && (
                        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
                          具体时间请查看公告详情
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell>
                      <Link
                        href={future.announcement_url}
                        target="_blank"
                        rel="noopener"
                        sx={{ display: 'flex', alignItems: 'center' }}
                      >
                        <Chip
                          label="查看"
                          size="small"
                          icon={<OpenInNew fontSize="small" />}
                          clickable
                          color="warning"
                          sx={{ height: 24, fontSize: '0.75rem' }}
                        />
                      </Link>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </Box>
      )}

      {/* 已上线合约列表 */}
      <Typography variant="h5" gutterBottom sx={{ mt: 4, mb: 2 }}>
        已上线的合约
      </Typography>

      {/* 筛选栏 */}
      <Paper sx={{ p: 2, mb: 2, display: 'flex', gap: 2, flexWrap: 'wrap', alignItems: 'center' }}>
        <ToggleButtonGroup
          size="small"
          exclusive
          value={filters.source}
          onChange={(_, value: SourceFilter | null) => value && setFilters(f => ({ ...f, source: value }))}
        >
          <ToggleButton value="all">全部</ToggleButton>
          <ToggleButton value="alpha">上过 Alpha</ToggleButton>
          <ToggleButton value="cex">未经 Alpha</ToggleButton>
        </ToggleButtonGroup>
        <TextField
          select
          size="small"
          label="币安首次上线"
          value={filters.since}
          onChange={e => setFilters(f => ({ ...f, since: e.target.value as SinceFilter }))}
          sx={{ minWidth: 150 }}
        >
          {SINCE_OPTIONS.map(option => (
            <MenuItem key={option.value} value={option.value}>
              {option.label}
            </MenuItem>
          ))}
        </TextField>
        <TextField
          size="small"
          label="搜索币种"
          value={search}
          onChange={e => setSearch(e.target.value)}
          sx={{ minWidth: 150 }}
        />
        {manageMode && (
          <>
            <TextField
              select
              size="small"
              label="隐藏状态"
              value={hiddenFilter}
              onChange={e => setHiddenFilter(e.target.value as HiddenFilter)}
              sx={{ minWidth: 120 }}
            >
              <MenuItem value="all">全部</MenuItem>
              <MenuItem value="visible">显示中</MenuItem>
              <MenuItem value="hidden">已隐藏</MenuItem>
            </TextField>
            <Box sx={{ flex: 1 }} />
            <Button
              variant="contained"
              color="error"
              size="small"
              startIcon={<VisibilityOff />}
              disabled={selected.size === 0 || savingHidden}
              onClick={() => updateHidden(Array.from(selected), true)}
            >
              隐藏所选（{selected.size}）
            </Button>
            <Button
              variant="outlined"
              size="small"
              startIcon={<Visibility />}
              disabled={selected.size === 0 || savingHidden}
              onClick={() => updateHidden(Array.from(selected), false)}
            >
              恢复所选
            </Button>
          </>
        )}
      </Paper>

      <TableContainer component={Paper}>
        <Table>
          <TableHead sx={{ '& th': { whiteSpace: 'nowrap' } }}>
            <TableRow>
              {manageMode && (
                <TableCell padding="checkbox">
                  <Checkbox
                    size="small"
                    checked={allVisibleSelected}
                    indeterminate={!allVisibleSelected && visibleCoins.some(c => selected.has(c.futures_symbol))}
                    onChange={toggleSelectAll}
                  />
                </TableCell>
              )}
              <TableCell width="70">排名</TableCell>
              <TableCell width="120">币种</TableCell>
              <TableCell width="180" sortDirection={sortKey === 'listing_time' ? sortOrder : false}>
                {renderSortLabel('listing_time', (
                  <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
                    <Schedule fontSize="small" />
                    合约上线时间
                  </Box>
                ))}
              </TableCell>
              <TableCell width="120" sortDirection={sortKey === 'first_listed' ? sortOrder : false}>
                {renderSortLabel('first_listed', (
                  <Tooltip title="币安现货与合约中较早的上线日期，用来区分新项目和老币">
                    <span>币安首次上线</span>
                  </Tooltip>
                ))}
              </TableCell>
              <TableCell align="right" width="120">现货价格</TableCell>
              <TableCell align="right" width="120">合约价格</TableCell>
              <TableCell align="right" width="100">24h涨跌</TableCell>
              <TableCell align="right" width="110">流通市值</TableCell>
              <TableCell align="right" width="110" sortDirection={sortKey === 'fdv' ? sortOrder : false}>
                {renderSortLabel('fdv', (
                  <Tooltip title="完全稀释估值 (FDV)">
                    <span>FDV</span>
                  </Tooltip>
                ))}
              </TableCell>
              <TableCell align="right" width="120" sortDirection={sortKey === 'open_interest' ? sortOrder : false}>
                {renderSortLabel('open_interest', '未平仓量')}
              </TableCell>
              <TableCell align="right" width="120">24h成交量</TableCell>
              <TableCell width="100">链接</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {visibleCoins.length === 0 ? (
              <TableRow>
                <TableCell colSpan={columnCount} align="center" sx={{ py: 4 }}>
                  <Typography color="text.secondary">
                    {items.length === 0 ? '暂无合约数据' : '没有符合筛选条件的合约'}
                  </Typography>
                </TableCell>
              </TableRow>
            ) : (
              visibleCoins.map((coin, index) => (
                <TableRow
                  key={coin.futures_symbol}
                  hover
                  selected={manageMode && selected.has(coin.futures_symbol)}
                  sx={{
                    '&:hover': { backgroundColor: 'action.hover' },
                    // 今日上线的高亮显示
                    ...(isToday(coin.futures_data?.listing_time) && {
                      backgroundColor: 'success.50',
                    }),
                    ...(coin.hidden && { opacity: 0.45 }),
                  }}
                >
                  {manageMode && (
                    <TableCell padding="checkbox">
                      <Checkbox
                        size="small"
                        checked={selected.has(coin.futures_symbol)}
                        onChange={() => toggleSelected(coin.futures_symbol)}
                      />
                    </TableCell>
                  )}

                  <TableCell>
                    <Typography variant="body2" fontWeight="medium">
                      #{index + 1}
                    </Typography>
                  </TableCell>

                  <TableCell>
                    <Box>
                      <Typography variant="body1" fontWeight="bold" sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                        {coin.symbol}
                        {coin.hidden && <VisibilityOff sx={{ fontSize: 14 }} color="disabled" />}
                      </Typography>
                      <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                        {coin.name}
                      </Typography>
                      <Chip
                        label={coin.source === 'alpha' ? 'Alpha' : '非 Alpha'}
                        size="small"
                        variant="outlined"
                        color={coin.source === 'alpha' ? 'primary' : 'default'}
                        sx={{ mt: 0.5, height: 18, fontSize: '0.65rem' }}
                      />
                    </Box>
                  </TableCell>

                  <TableCell>
                    <Box>
                      <Typography variant="body2">
                        {formatTime(coin.futures_data?.listing_time || '')}
                      </Typography>
                      {isToday(coin.futures_data?.listing_time) && (
                        <Chip
                          label="今日上线"
                          size="small"
                          color="success"
                          sx={{ mt: 0.5, height: 20, fontSize: '0.7rem' }}
                        />
                      )}
                    </Box>
                  </TableCell>

                  <TableCell>
                    <Tooltip title={coin.spot_listed_at ? `现货上线：${formatDate(coin.spot_listed_at)}` : '无现货或尚未获取现货上线时间'}>
                      <Typography variant="body2">
                        {formatDate(coin.first_listed_at)}
                      </Typography>
                    </Tooltip>
                  </TableCell>

                  <TableCell align="right">
                    <Typography variant="body2" fontWeight="medium">
                      {coin.spot_symbol || coin.source === 'alpha' ? formatPrice(coin.current_price) : '-'}
                    </Typography>
                  </TableCell>

                  <TableCell align="right">
                    <Typography variant="body2" fontWeight="medium">
                      {formatPrice(coin.futures_data?.futures_price)}
                    </Typography>
                  </TableCell>

                  <TableCell align="right">
                    {coin.price_change !== null && coin.price_change !== undefined ? (
                      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 0.5 }}>
                        {coin.price_change > 0 ? (
                          <TrendingUp fontSize="small" sx={{ color: 'success.main' }} />
                        ) : (
                          <TrendingDown fontSize="small" sx={{ color: 'error.main' }} />
                        )}
                        <Typography
                          variant="body2"
                          fontWeight="medium"
                          sx={{ color: getPriceChangeColor(coin.price_change) }}
                        >
                          {coin.price_change > 0 ? '+' : ''}{coin.price_change.toFixed(2)}%
                        </Typography>
                      </Box>
                    ) : (
                      <Typography variant="body2" color="text.secondary">
                        -
                      </Typography>
                    )}
                  </TableCell>

                  <TableCell align="right">
                    <Typography variant="body2">
                      {formatLargeNumber(coin.market_cap)}
                    </Typography>
                  </TableCell>

                  <TableCell align="right">
                    <Typography variant="body2" sx={{ color: 'text.secondary' }}>
                      {coin.fdv && coin.fdv > 0 ? formatLargeNumber(coin.fdv) : '-'}
                    </Typography>
                  </TableCell>

                  <TableCell align="right">
                    <Typography variant="body2">
                      {formatLargeNumber(coin.futures_data?.open_interest)}
                    </Typography>
                  </TableCell>

                  <TableCell align="right">
                    <Typography variant="body2">
                      {formatLargeNumber(coin.volume_24h)}
                    </Typography>
                  </TableCell>

                  <TableCell>
                    <Box sx={{ display: 'flex', gap: 1 }}>
                      {coin.spot_symbol && (
                        <Link
                          href={`https://www.binance.com/zh-CN/trade/${coin.spot_symbol.replace(/USDT$/, '')}_USDT`}
                          target="_blank"
                          rel="noopener"
                          sx={{ display: 'flex', alignItems: 'center' }}
                        >
                          <Chip
                            label="现货"
                            size="small"
                            icon={<OpenInNew fontSize="small" />}
                            clickable
                            sx={{ height: 24, fontSize: '0.75rem' }}
                          />
                        </Link>
                      )}
                      <Link
                        href={`https://www.binance.com/zh-CN/futures/${coin.futures_symbol}`}
                        target="_blank"
                        rel="noopener"
                        sx={{ display: 'flex', alignItems: 'center' }}
                      >
                        <Chip
                          label="合约"
                          size="small"
                          icon={<OpenInNew fontSize="small" />}
                          clickable
                          color="primary"
                          sx={{ height: 24, fontSize: '0.75rem' }}
                        />
                      </Link>
                    </Box>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </TableContainer>

      {/* 未解锁：输入访问密码查看完整列表 */}
      {hiddenCount > 0 && (
        <Paper
          component="form"
          onSubmit={handleUnlock}
          sx={{ mt: 2, p: 3, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}
        >
          <Typography variant="h6" sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <Lock />
            还有 {hiddenCount} 个合约未显示
          </Typography>
          <Typography variant="body2" color="text.secondary">
            输入访问密码查看完整列表
          </Typography>
          <Box sx={{ display: 'flex', gap: 1, alignItems: 'flex-start' }}>
            <TextField
              type="password"
              size="small"
              label="访问密码"
              value={password}
              onChange={e => {
                setPassword(e.target.value);
                setPasswordError(false);
              }}
              error={passwordError}
              helperText={passwordError ? '密码错误' : ' '}
              autoComplete="off"
            />
            <Button type="submit" variant="contained" disabled={!password}>
              解锁
            </Button>
          </Box>
        </Paper>
      )}

      {/* 底部说明 */}
      <Box sx={{ mt: 2 }}>
        <Typography variant="caption" color="text.secondary">
          * 数据每 5 分钟采集一次，页面每分钟刷新
        </Typography>
        <br />
        <Typography variant="caption" color="text.secondary">
          * 绿色背景表示今日新上线的合约
        </Typography>
        <br />
        <Typography variant="caption" color="text.secondary">
          * 「币安首次上线」取现货与合约中较早的上线日期，可用于筛掉老币
        </Typography>
        <br />
        <Typography variant="caption" color="text.secondary">
          * 未经 Alpha 的币种暂无流通量数据，流通市值和 FDV 显示为「-」
        </Typography>
      </Box>

      {/* 管理令牌 */}
      <Dialog open={adminDialogOpen} onClose={() => setAdminDialogOpen(false)}>
        <form onSubmit={handleAdminLogin}>
          <DialogTitle>进入管理模式</DialogTitle>
          <DialogContent>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
              输入后端配置的 ADMIN_TOKEN。管理模式下可以隐藏合约，隐藏后所有访客都看不到。
            </Typography>
            <TextField
              autoFocus
              fullWidth
              type="password"
              size="small"
              label="管理令牌"
              value={adminTokenInput}
              onChange={e => {
                setAdminTokenInput(e.target.value);
                setAdminError(null);
              }}
              error={!!adminError}
              helperText={adminError || ' '}
              autoComplete="off"
            />
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setAdminDialogOpen(false)}>取消</Button>
            <Button type="submit" variant="contained" disabled={!adminTokenInput.trim()}>
              进入
            </Button>
          </DialogActions>
        </form>
      </Dialog>

      {/* 提示信息 */}
      <Snackbar
        open={snackbar.open}
        autoHideDuration={4000}
        onClose={handleCloseSnackbar}
        anchorOrigin={{ vertical: 'top', horizontal: 'center' }}
      >
        <Alert onClose={handleCloseSnackbar} severity={snackbar.severity} sx={{ width: '100%' }}>
          {snackbar.message}
        </Alert>
      </Snackbar>
    </Container>
  );
};

export default FuturesPage;
