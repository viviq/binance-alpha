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
} from '@mui/material';
import {
  TrendingUp,
  TrendingDown,
  Schedule,
  OpenInNew,
  Refresh,
  Lock,
} from '@mui/icons-material';
import { format } from 'date-fns';
import { zhCN } from 'date-fns/locale';
import { CoinData } from '../types';
import { useAppStore } from '../store/useAppStore';
import { ApiService } from '../services/api';

// 可排序的列
type SortKey = 'listing_time' | 'fdv' | 'open_interest';
type SortOrder = 'asc' | 'desc';

const SORT_LABELS: Record<SortKey, string> = {
  listing_time: '合约上线时间',
  fdv: 'FDV',
  open_interest: '未平仓量',
};

// 取排序用的数值；缺失返回 null（无论升序降序都排在最后）
const getSortValue = (coin: CoinData, key: SortKey): number | null => {
  switch (key) {
    case 'listing_time': {
      const t = Date.parse(coin.futures_data?.listing_time || '');
      return Number.isNaN(t) ? null : t;
    }
    case 'fdv':
      return coin.fdv && coin.fdv > 0 ? coin.fdv : null;
    case 'open_interest':
      return coin.futures_data?.open_interest ?? null;
  }
};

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

interface UpcomingFuture {
  symbol: string;
  name?: string;
  announcement_title: string;
  announcement_url: string;
  expected_listing_date?: string;
  expected_listing_time?: string;
  created_at: string;
}

const FuturesPage: React.FC = () => {
  const { coins, loading, error } = useAppStore();
  const [futuresCoins, setFuturesCoins] = useState<CoinData[]>([]);
  const [upcomingFutures, setUpcomingFutures] = useState<UpcomingFuture[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>('listing_time');
  const [sortOrder, setSortOrder] = useState<SortOrder>('desc');
  const [unlocked, setUnlocked] = useState<boolean>(isUnlockedToday);
  const [password, setPassword] = useState('');
  const [passwordError, setPasswordError] = useState(false);
  const [snackbar, setSnackbar] = useState<{
    open: boolean;
    message: string;
    severity: 'success' | 'error' | 'info';
  }>({
    open: false,
    message: '',
    severity: 'info',
  });

  // 筛选和排序有合约的币种
  // 重要：只显示上过Alpha并且上了合约的币种
  useEffect(() => {
    const filtered = coins
      .filter(coin => {
        // 必须条件1：有合约数据且已上线
        const hasFutures = coin.futures_data?.is_listed && coin.futures_data?.listing_time;
        if (!hasFutures) return false;

        // 必须条件2：上过Alpha（有alpha_id或alpha_listing_time）
        if (!coin.alpha_id && !coin.alpha_listing_time) return false;

        // 必须条件3：有有效的价格数据（避免显示空数据）
        return !!coin.current_price && coin.current_price > 0;
      });
    setFuturesCoins(filtered);
  }, [coins]);

  // 按当前排序列和方向排序；缺失值始终排在最后
  const sortedCoins = useMemo(() => {
    const direction = sortOrder === 'asc' ? 1 : -1;
    return [...futuresCoins].sort((a, b) => {
      const va = getSortValue(a, sortKey);
      const vb = getSortValue(b, sortKey);
      if (va === null && vb === null) return a.symbol.localeCompare(b.symbol);
      if (va === null) return 1;
      if (vb === null) return -1;
      return va === vb ? a.symbol.localeCompare(b.symbol) : (va - vb) * direction;
    });
  }, [futuresCoins, sortKey, sortOrder]);

  // 未解锁时只渲染前几行（不渲染隐藏行，避免通过模糊/样式绕过）
  const visibleCoins = unlocked ? sortedCoins : sortedCoins.slice(0, PREVIEW_ROWS);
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
    } else {
      return `$${formatNumber(price, 6)}`;
    }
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
      setSnackbar({
        open: true,
        message: `成功刷新 ${result.count} 条合约公告`,
        severity: 'success',
      });
    } catch (error: any) {
      console.error('刷新失败:', error);
      setSnackbar({
        open: true,
        message: error.message || '刷新失败，请稍后重试',
        severity: 'error',
      });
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

  const getBinanceUrl = (symbol: string, isFutures: boolean = false) => {
    if (isFutures) {
      return `https://www.binance.com/zh-CN/futures/${symbol}USDT`;
    }
    return `https://www.binance.com/zh-CN/trade/${symbol}_USDT`;
  };

  if (loading && futuresCoins.length === 0) {
    return (
      <Container maxWidth="xl" sx={{ mt: 4, display: 'flex', justifyContent: 'center' }}>
        <CircularProgress />
      </Container>
    );
  }

  return (
    <Container maxWidth="xl" sx={{ mt: 3, mb: 3 }}>
      {/* 页面标题 */}
      <Box sx={{ mb: 3 }}>
        <Typography variant="h4" component="h1" gutterBottom>
          合约上线追踪
        </Typography>
        <Typography variant="body2" color="text.secondary">
          显示所有已上线永续合约的币种，当前按{SORT_LABELS[sortKey]}{sortOrder === 'desc' ? '降序' : '升序'}排列（点击「合约上线时间」「FDV」「未平仓量」列头可切换）
        </Typography>
      </Box>

      {/* 错误提示 */}
      {error && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}

      {/* 统计信息 */}
      <Box sx={{ mb: 3, display: 'flex', gap: 2, flexWrap: 'wrap' }}>
        <Paper sx={{ p: 2, flex: 1, minWidth: 200 }}>
          <Typography variant="body2" color="text.secondary">
            合约总数
          </Typography>
          <Typography variant="h5">
            {futuresCoins.length}
          </Typography>
        </Paper>
        <Paper sx={{ p: 2, flex: 1, minWidth: 200 }}>
          <Typography variant="body2" color="text.secondary">
            今日新增
          </Typography>
          <Typography variant="h5">
            {futuresCoins.filter(coin => {
              const listingTime = new Date(coin.futures_data?.listing_time || '');
              const today = new Date();
              return listingTime.toDateString() === today.toDateString();
            }).length}
          </Typography>
        </Paper>
        <Paper sx={{ p: 2, flex: 1, minWidth: 200 }}>
          <Typography variant="body2" color="text.secondary">
            本周新增
          </Typography>
          <Typography variant="h5">
            {futuresCoins.filter(coin => {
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
      <TableContainer component={Paper}>
        <Table>
          <TableHead>
            <TableRow>
              <TableCell width="80">排名</TableCell>
              <TableCell width="120">币种</TableCell>
              <TableCell width="180" sortDirection={sortKey === 'listing_time' ? sortOrder : false}>
                {renderSortLabel('listing_time', (
                  <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
                    <Schedule fontSize="small" />
                    合约上线时间
                  </Box>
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
            {sortedCoins.length === 0 ? (
              <TableRow>
                <TableCell colSpan={11} align="center" sx={{ py: 4 }}>
                  <Typography color="text.secondary">
                    暂无合约数据
                  </Typography>
                </TableCell>
              </TableRow>
            ) : (
              visibleCoins.map((coin, index) => (
                <TableRow
                  key={coin.symbol}
                  hover
                  sx={{
                    '&:hover': { backgroundColor: 'action.hover' },
                    // 今日上线的高亮显示
                    ...(new Date(coin.futures_data?.listing_time || '').toDateString() === new Date().toDateString() && {
                      backgroundColor: 'success.50',
                    }),
                  }}
                >
                  <TableCell>
                    <Typography variant="body2" fontWeight="medium">
                      #{index + 1}
                    </Typography>
                  </TableCell>

                  <TableCell>
                    <Box>
                      <Typography variant="body1" fontWeight="bold">
                        {coin.symbol}
                      </Typography>
                      <Typography variant="caption" color="text.secondary">
                        {coin.name}
                      </Typography>
                    </Box>
                  </TableCell>

                  <TableCell>
                    <Tooltip title="合约上线时间">
                      <Box>
                        <Typography variant="body2">
                          {formatTime(coin.futures_data?.listing_time || '')}
                        </Typography>
                        {new Date(coin.futures_data?.listing_time || '').toDateString() === new Date().toDateString() && (
                          <Chip
                            label="今日上线"
                            size="small"
                            color="success"
                            sx={{ mt: 0.5, height: 20, fontSize: '0.7rem' }}
                          />
                        )}
                      </Box>
                    </Tooltip>
                  </TableCell>

                  <TableCell align="right">
                    <Typography variant="body2" fontWeight="medium">
                      {formatPrice(coin.current_price)}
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
                    <Tooltip title="完全稀释估值 (FDV) = 总供应量 × 当前价格">
                      <Typography variant="body2" sx={{ color: 'text.secondary' }}>
                        {coin.fdv && coin.fdv > 0 ? (
                          formatLargeNumber(coin.fdv)
                        ) : (
                          '-'
                        )}
                      </Typography>
                    </Tooltip>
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
                      <Link
                        href={getBinanceUrl(coin.symbol, false)}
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
                      <Link
                        href={getBinanceUrl(coin.symbol, true)}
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
          * 数据更新频率：每分钟
        </Typography>
        <br />
        <Typography variant="caption" color="text.secondary">
          * 绿色背景表示今日新上线的合约
        </Typography>
        <br />
        <Typography variant="caption" color="text.secondary">
          * 价格数据优先级：现货价格 &gt; 合约价格 &gt; 链上价格，确保数据准确性
        </Typography>
        <br />
        <Typography variant="caption" color="text.secondary">
          * FDV为完全稀释估值，计算公式：总供应量 × 当前价格
        </Typography>
      </Box>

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
