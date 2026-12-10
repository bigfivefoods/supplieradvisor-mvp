'use client';

import { useCallback, useEffect, useMemo, useRef, useState, Suspense } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { usePrivy } from '@privy-io/react-auth';
import {
  useAccount,
  useWriteContract,
  useWaitForTransactionReceipt,
  usePublicClient,
} from 'wagmi';
import { parseEther, parseEventLogs } from 'viem';
import { fetchOnchainPayeeWallet } from '@/lib/business/payee-wallet-client';
import {
  Plus,
  Trash2,
  FileText,
  X,
  Loader2,
  Wallet,
  CheckCircle,
  Package,
  Truck,
  Shield,
  Clock,
  Star,
  ExternalLink,
  Mail,
} from 'lucide-react';
import { toast } from 'sonner';
import { getSelectedCompanyId } from '@/lib/containers/company';
import { getCanonicalUserId } from '@/lib/auth/identity';
import {
  isSupplierPoEscrowEnabled,
  poStatusBadgeClass,
  type PoLineItem,
} from '@/lib/procurement/types';
import {
  SA_VAT_RATE,
  VAT_TREATMENTS,
  VAT_TREATMENT_LABEL,
  computePoVat,
  defaultPoVatRate,
  normalizeVatTreatment,
} from '@/lib/procurement/po-vat';
import { purchaseOrderWhatsAppText } from '@/lib/invites/whatsapp';
import WhatsAppShareButton from '@/components/ui/WhatsAppShareButton';
import {
  PoPortalThread,
  PoSupplierChain,
} from '@/components/suppliers/PoSupplierChain';
import { CONTRACTS } from '@/lib/contracts/config';
import POEscrowV2ABI from '@/lib/contracts/abi/POEscrowV2.json';
import {
  fiatToEthString,
  getEthDemoRateFiat,
  getPoEscrowAddress,
  escrowTxUrl,
  type EscrowLinkKind,
} from '@/lib/contracts/escrow';
import WalletConnectBar from '@/components/onchain/WalletConnectBar';
import UsdcEscrowActions from '@/components/onchain/UsdcEscrowActions';
import EscrowStepper from '@/components/onchain/EscrowStepper';
import EscrowDisputeButton from '@/components/onchain/EscrowDisputeButton';
import SettleModeChip from '@/components/procurement/SettleModeChip';
import PoReceiveDialog from '@/components/procurement/PoReceiveDialog';
import { isUsdcEscrowEnabled } from '@/lib/contracts/usdcEscrow';
import { useApiAuth } from '@/lib/client/use-api-auth';
import {
  CompanyRequired,
  SuppliersHeader,
  SuppliersPage,
} from '@/components/suppliers/SuppliersShell';
import FxRateStrip from '@/components/fx/FxRateStrip';
import { COMMON_CURRENCIES } from '@/lib/inventory/types';
import { formatMoneyDisplay } from '@/lib/format/money';
import { isFixturePath } from '@/lib/preview/fixture-href';
import { COST_CATEGORIES } from '@/lib/manufacturing/cost-structure';
import {
  SrmBoard,
  SrmEmpty,
  SrmSearch,
  SrmSkeleton,
  SrmToolbar,
  SrmViewSwitch,
  srmFocus,
} from '@/components/suppliers/srm/SrmDesk';
import { matchesQuery, PO_BOARD_COLUMNS, poBoardColumn, type SrmView } from '@/lib/suppliers/srm-desk';

const PoProcessGuide = dynamic(
  () => import('@/components/suppliers/PoProcessGuide'),
  { ssr: false }
);

const PRODUCT_TYPE_LABELS: Record<string, string> = {
  finished_good: 'Finished goods',
  raw_material: 'Raw materials',
  component: 'Components',
  packaging: 'Packaging',
  service: 'Services',
  other: 'Other',
};

function productTypeLabel(type: string | null | undefined): string {
  const key = String(type || 'other').toLowerCase();
  return PRODUCT_TYPE_LABELS[key] || key.replace(/_/g, ' ');
}

/** Sellable line from supplier agreement, supplier inventory, or buyer stock */
type SupplierCatalogueItem = {
  key: string;
  source: 'agreement' | 'inventory' | 'buyer_inventory';
  seller_product_id: number | null;
  product_name: string;
  sku: string | null;
  product_type: string | null;
  uom: string | null;
  unit_price: number;
  currency: string;
  agreement_title?: string | null;
  primary_image_url?: string | null;
  public_id?: string | null;
  onchain_hash?: string | null;
  onchain_status?: string | null;
  onchain_tx_hash?: string | null;
  onchain_chain?: string | null;
};

const CATALOGUE_TYPE_ORDER = [
  'finished_good',
  'service',
  'raw_material',
  'component',
  'packaging',
  'other',
];

function groupCatalogueByType(rows: SupplierCatalogueItem[]) {
  const byType = new Map<string, SupplierCatalogueItem[]>();
  for (const p of rows) {
    const key = String(p.product_type || 'other').toLowerCase() || 'other';
    const list = byType.get(key) || [];
    list.push(p);
    byType.set(key, list);
  }
  const typeKeys = [
    ...CATALOGUE_TYPE_ORDER.filter((k) => byType.has(k)),
    ...[...byType.keys()].filter((k) => !CATALOGUE_TYPE_ORDER.includes(k)).sort(),
  ];
  return typeKeys.map((k) => ({
    type: k,
    items: byType.get(k) || [],
  }));
}

const PO_ESCROW_ADDRESS = getPoEscrowAddress() || CONTRACTS.POEscrowV2.address;
/** Demo ZAR→ETH rate for fundPO msg.value — override via NEXT_PUBLIC_ETH_DEMO_RATE */
const ETH_RATE_ZAR = getEthDemoRateFiat();

type PendingEscrowLink = {
  supabasePoId: number;
  txHash: `0x${string}`;
  supplierWallet: string | null;
  onchainPoId: string | number | null;
  kind: EscrowLinkKind;
};

type BookSupplier = {
  id: number;
  trading_name: string;
  linked_profile_id?: number | null;
  wallet_ready?: boolean;
  invite_status?: string | null;
  status?: string | null;
  verified?: boolean | null;
  otifef_pct?: number | null;
  phone?: string | null;
  contact_name?: string | null;
  email?: string | null;
  payment_terms?: string | null;
  vat_number?: string | null;
  metadata?: Record<string, unknown> | null;
};

type PurchaseOrder = {
  id: number;
  buyer_profile_id: number;
  supplier_id?: number | null;
  supplier_profile_id?: number | null;
  supplier_name?: string | null;
  supplier_phone?: string | null;
  supplier_contact_name?: string | null;
  supplier_email?: string | null;
  po_number?: string | null;
  order_number?: string | null;
  total_amount?: number | null;
  subtotal?: number | null;
  tax_amount?: number | null;
  status: string;
  production_status?: string | null;
  description?: string | null;
  items?: PoLineItem[] | null;
  currency?: string | null;
  promised_date?: string | null;
  actual_delivery_date?: string | null;
  order_quantity?: number | null;
  delivered_quantity?: number | null;
  damaged_quantity?: number | null;
  payment_terms?: string | null;
  onchain_tx?: string | null;
  onchain_po_id?: string | number | null;
  supplier_wallet?: string | null;
  supplier_wallet_ready?: boolean;
  /** Set when seller creates invoice from this PO (column may be absent pre-migration) */
  invoice_id?: number | null;
  invoice_number?: string | null;
  /** false = seller invoiced but not shared to buyer yet */
  invoice_shared?: boolean | null;
  created_at?: string;
  metadata?: Record<string, unknown> | null;
  fulfilment_status?: string | null;
  /** Hub / call-off */
  order_kind?: 'standard' | 'hub' | 'call_off' | string | null;
  parent_po_id?: number | null;
  call_off_window_end?: string | null;
  call_off_window_months?: number | null;
  hub_quantity?: number | null;
  called_off_quantity?: number | null;
  remaining_quantity?: number | null;
  /** Cost allocation (manufacturing cost objects) */
  business_unit_id?: number | null;
  work_center_id?: number | null;
  work_station_id?: number | null;
  asset_id?: number | null;
  cost_category?: string | null;
  cost_allocations?: Array<Record<string, unknown>> | null;
  cost_entry_id?: number | null;
  cost_journal_entry_id?: number | null;
  cost_allocated_at?: string | null;
};

type CostOption = { id: number; code?: string | null; name: string };

export default function SupplierPurchaseOrdersPage() {
  return (
    <CompanyRequired>
      <Suspense
        fallback={
          <div className="flex justify-center py-20">
            <Loader2 className="w-8 h-8 animate-spin text-[#00b4d8]" />
          </div>
        }
      >
        <PoInner />
      </Suspense>
    </CompanyRequired>
  );
}

function PoInner() {
  const { user, ready } = usePrivy();
  const searchParams = useSearchParams();
  const fixturePo = isFixturePath('/preview/po');
  const companyId = getSelectedCompanyId()!;
  const privyUserId = getCanonicalUserId(user?.id);
  const { withAuth, withAuthJson } = useApiAuth();
  const preselectSupplierId = Number(searchParams.get('supplierId') || 0) || null;
  const peerProfileId =
    Number(searchParams.get('peer') || searchParams.get('sellerProfileId') || 0) ||
    null;
  const fromListingId = Number(searchParams.get('fromListing') || 0) || null;
  const listingTitle = String(searchParams.get('q') || '').trim();
  const focusPo = String(searchParams.get('po') || '').trim();
  const escrowEnabled = isSupplierPoEscrowEnabled();

  const { address: connectedWallet } = useAccount();
  const publicClient = usePublicClient();
  const {
    writeContract,
    data: txHash,
    isPending: isContractPending,
    error: writeError,
    isError: isWriteError,
    reset: resetWrite,
  } = useWriteContract();
  const { isLoading: isConfirming, isSuccess: isConfirmed } = useWaitForTransactionReceipt({
    hash: txHash,
  });

  const pendingSubmitRef = useRef<{
    supabasePoId: number;
    supplierWallet: string | null;
    onchainPoId: string | number | null;
    kind: EscrowLinkKind;
  } | null>(null);
  const autoLinkDoneForHashRef = useRef<string | null>(null);
  const writeErrorToastedRef = useRef<string | null>(null);

  const [tab, setTab] = useState<'create' | 'pipeline' | 'guide'>(
    isFixturePath('/preview/po') ? 'pipeline' : 'create'
  );
  const [filter, setFilter] = useState<'all' | 'open' | 'completed' | 'onchain'>('all');
  const [pipelineView, setPipelineView] = useState<SrmView>('list');
  const [pipelineQuery, setPipelineQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [linking, setLinking] = useState(false);
  const [pendingLink, setPendingLink] = useState<PendingEscrowLink | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);

  const [suppliers, setSuppliers] = useState<BookSupplier[]>([]);
  const [purchaseOrders, setPurchaseOrders] = useState<PurchaseOrder[]>([]);
  const [counts, setCounts] = useState({
    total: 0,
    open: 0,
    completed: 0,
    onchain: 0,
    draft: 0,
    cancelled: 0,
  });

  const [selectedSrmId, setSelectedSrmId] = useState<number | null>(null);
  const [description, setDescription] = useState('');
  const [promisedDate, setPromisedDate] = useState('');
  const [paymentTerms, setPaymentTerms] = useState('Net 30');
  const [paymentTermsOptions, setPaymentTermsOptions] = useState<string[]>([
    'Net 7',
    'Net 14',
    'Net 30',
    'Net 45',
    'Net 60',
    'COD (Cash on delivery)',
    'CIA (Cash in advance)',
    'On receipt',
  ]);
  const supplierTermsPinned = useRef(false);
  const applySupplierTerms = useCallback((supplier: BookSupplier | null | undefined) => {
    const t = String(supplier?.payment_terms || '').trim();
    if (!t) return;
    supplierTermsPinned.current = true;
    setPaymentTerms(t);
    setPaymentTermsOptions((opts) => (opts.includes(t) ? opts : [t, ...opts]));
  }, []);
  /** standard | hub (blanket) | call_off */
  const [orderKind, setOrderKind] = useState<'standard' | 'hub' | 'call_off'>(
    'standard'
  );
  const [callOffWindowMonths, setCallOffWindowMonths] = useState(3);
  const [parentHubPoId, setParentHubPoId] = useState<number | null>(null);
  const [poCurrency, setPoCurrency] = useState('ZAR');
  const [useEscrow, setUseEscrow] = useState(false);
  const [supplierWallet, setSupplierWallet] = useState('');
  /** Optional override for fundPO msg.value (ETH). Empty = demo fiat conversion. */
  const [escrowEthOverride, setEscrowEthOverride] = useState('');
  const usdcEnabled = isUsdcEscrowEnabled();
  /** Prefer USDC on Base for B2B demos; ETH Sepolia remains dev-only fallback */
  const [escrowAsset, setEscrowAsset] = useState<'eth' | 'usdc'>(
    usdcEnabled ? 'usdc' : 'eth'
  );
  const [lineItems, setLineItems] = useState<PoLineItem[]>([
    { product_id: null, item_name: '', quantity: 1, unit_price: 0, uom: 'ea' },
  ]);
  /** Cost centre allocation — collapsed until needed (start of process) */
  const [costAllocOpen, setCostAllocOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  /** Inline add & invite supplier panel */
  const [showAddSupplier, setShowAddSupplier] = useState(false);
  const [addingSupplier, setAddingSupplier] = useState(false);
  const [newSupplier, setNewSupplier] = useState({
    trading_name: '',
    contact_email: '',
    contact_name: '',
    contact_phone: '',
    sendInvite: true,
  });
  /** Cost centre allocation — BU / work centre / station / asset */
  const [costBuId, setCostBuId] = useState<number | null>(null);
  const [costWcId, setCostWcId] = useState<number | null>(null);
  const [costWsId, setCostWsId] = useState<number | null>(null);
  const [costAssetId, setCostAssetId] = useState<number | null>(null);
  const [costCategory, setCostCategory] = useState('materials');
  const [relatedInvoiceNumber, setRelatedInvoiceNumber] = useState('');
  const [costBus, setCostBus] = useState<CostOption[]>([]);
  const [costWcs, setCostWcs] = useState<CostOption[]>([]);
  const [costWss, setCostWss] = useState<CostOption[]>([]);
  const [costAssets, setCostAssets] = useState<CostOption[]>([]);
  const [costStructureLoaded, setCostStructureLoaded] = useState(false);
  /** Selected supplier’s sellable catalogue (agreements + their inventory) */
  const [supplierCatalogue, setSupplierCatalogue] = useState<
    SupplierCatalogueItem[]
  >([]);
  const [catalogueLoading, setCatalogueLoading] = useState(false);
  const [catalogueWarning, setCatalogueWarning] = useState<string | null>(null);
  const [catalogueSearch, setCatalogueSearch] = useState('');
  const [catalogueReadiness, setCatalogueReadiness] = useState<{
    score: number;
    level: string;
    label: string;
    tips: string[];
    sellableProducts: number;
    agreementLines: number;
  } | null>(null);
  /** Which catalogue key is bound to each line (for dropdown state) */
  const [lineCatalogueKeys, setLineCatalogueKeys] = useState<(string | null)[]>(
    [null]
  );

  const [deliveryPo, setDeliveryPo] = useState<PurchaseOrder | null>(null);
  const [deliveryForm, setDeliveryForm] = useState({
    actual_delivery_date: new Date().toISOString().slice(0, 10),
    delivered_quantity: 0,
    damaged_quantity: 0,
    promised_date: '',
  });
  const [busyId, setBusyId] = useState<number | null>(null);

  const selectedSupplier = suppliers.find((s) => s.id === selectedSrmId) || null;

  /** VAT: line prices are ex VAT. 15% by default for a VAT-registered supplier; escrow stays ex VAT. */
  const [vatRateChoice, setVatRateChoice] = useState<number | null>(null);
  const supplierVatNumber =
    selectedSupplier?.vat_number ??
    ((selectedSupplier?.metadata?.book_profile as { vat_number?: string } | undefined)?.vat_number ?? null);
  const supplierDefaultVatRate = defaultPoVatRate(supplierVatNumber);
  const poVatRate = useEscrow ? 0 : (vatRateChoice ?? supplierDefaultVatRate);
  const poVat = useMemo(
    () => computePoVat(lineItems.filter((i) => String(i.item_name || '').trim()), poVatRate),
    [lineItems, poVatRate]
  );
  /** Order total including VAT. */
  const totalAmount = poVat.total;

  const openHubOrders = useMemo(() => {
    return purchaseOrders.filter((p) => {
      if (String(p.order_kind || '').toLowerCase() !== 'hub') return false;
      const st = String(p.status || '').toLowerCase();
      if (st === 'cancelled') return false;
      const rem =
        p.remaining_quantity != null
          ? Number(p.remaining_quantity)
          : Number(p.hub_quantity || p.order_quantity || 0) -
            Number(p.called_off_quantity || 0);
      return rem > 1e-9;
    });
  }, [purchaseOrders]);

  const selectedHub = useMemo(
    () => openHubOrders.find((h) => h.id === parentHubPoId) || null,
    [openHubOrders, parentHubPoId]
  );

  // Load selected supplier’s catalogue (price agreements + their inventory)
  useEffect(() => {
    if (!companyId || !selectedSrmId) {
      setSupplierCatalogue([]);
      setCatalogueWarning(null);
      setCatalogueReadiness(null);
      return;
    }
    let cancelled = false;
    setCatalogueLoading(true);
    setCatalogueWarning(null);
    void (async () => {
      try {
        const qs = new URLSearchParams({
          companyId: String(companyId),
          supplierId: String(selectedSrmId),
          currency: poCurrency,
        });
        const res = await fetch(`/api/suppliers/catalogue?${qs}`, {
          cache: 'no-store',
        });
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) {
          setSupplierCatalogue([]);
          setCatalogueWarning(
            (data as { error?: string }).error ||
              'Could not load supplier catalogue'
          );
          return;
        }
        const list = Array.isArray(
          (data as { items?: SupplierCatalogueItem[] }).items
        )
          ? (data as { items: SupplierCatalogueItem[] }).items
          : [];
        setSupplierCatalogue(list);
        setCatalogueWarning(
          (data as { warning?: string | null }).warning || null
        );
        const r = (data as { readiness?: typeof catalogueReadiness }).readiness;
        setCatalogueReadiness(r || null);

        // Once per session: soft-nudge supplier if catalogue empty but linked
        if (
          list.length === 0 &&
          selectedSupplier?.linked_profile_id &&
          typeof sessionStorage !== 'undefined'
        ) {
          const nudgeKey = `sa_cat_nudge_${companyId}_${selectedSrmId}`;
          try {
            if (!sessionStorage.getItem(nudgeKey)) {
              sessionStorage.setItem(nudgeKey, '1');
              const nudgeQs = new URLSearchParams({
                companyId: String(companyId),
                supplierId: String(selectedSrmId),
                currency: poCurrency,
                nudge: '1',
              });
              void fetch(`/api/suppliers/catalogue?${nudgeQs}`, {
                cache: 'no-store',
              });
            }
          } catch {
            /* private mode */
          }
        }
      } catch {
        if (!cancelled) {
          setSupplierCatalogue([]);
          setCatalogueWarning('Failed to load supplier catalogue');
        }
      } finally {
        if (!cancelled) setCatalogueLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [companyId, selectedSrmId, poCurrency, selectedSupplier?.linked_profile_id]);

  // Reset free lines when switching supplier (catalogue is supplier-specific)
  useEffect(() => {
    setLineItems([
      { product_id: null, item_name: '', quantity: 1, unit_price: 0, uom: 'ea' },
    ]);
    setLineCatalogueKeys([null]);
    setCatalogueSearch('');
  }, [selectedSrmId]);

  // Reprice catalogue-linked lines when supplier catalogue reloads (e.g. currency)
  useEffect(() => {
    if (!supplierCatalogue.length) return;
    setLineItems((prev) => {
      let changed = false;
      const next = prev.map((row, idx) => {
        const key = lineCatalogueKeys[idx];
        if (!key) return row;
        const cat = supplierCatalogue.find((c) => c.key === key);
        if (!cat) return row;
        const price = Number(cat.unit_price) || 0;
        if (
          row.unit_price === price &&
          row.item_name === cat.product_name &&
          row.product_id === cat.seller_product_id
        ) {
          return row;
        }
        changed = true;
        return {
          ...row,
          product_id: cat.seller_product_id,
          item_name: cat.product_name,
          unit_price: price,
          uom: cat.uom || row.uom || 'ea',
          primary_image_url: cat.primary_image_url || row.primary_image_url,
        };
      });
      return changed ? next : prev;
    });
  }, [supplierCatalogue, lineCatalogueKeys]);

  const filteredCatalogue = useMemo(() => {
    const q = catalogueSearch.trim().toLowerCase();
    if (!q) return supplierCatalogue;
    return supplierCatalogue.filter((i) => {
      const hay = [
        i.product_name,
        i.sku,
        i.product_type,
        i.agreement_title,
        i.source,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [supplierCatalogue, catalogueSearch]);

  const catalogueGroups = useMemo(() => {
    const agreement = filteredCatalogue.filter((i) => i.source === 'agreement');
    const inventory = filteredCatalogue.filter((i) => i.source === 'inventory');
    const buyerInventory = filteredCatalogue.filter(
      (i) => i.source === 'buyer_inventory'
    );
    const supplierTotal = supplierCatalogue.filter(
      (i) => i.source === 'agreement' || i.source === 'inventory'
    ).length;
    const buyerTotal = supplierCatalogue.filter(
      (i) => i.source === 'buyer_inventory'
    ).length;
    return {
      agreement,
      inventoryByType: groupCatalogueByType(inventory),
      buyerInventoryByType: groupCatalogueByType(buyerInventory),
      supplierTotal,
      buyerTotal,
      total: filteredCatalogue.length,
      unfilteredTotal: supplierCatalogue.length,
    };
  }, [filteredCatalogue, supplierCatalogue]);

  const applyCatalogueItem = (
    idx: number,
    catalogueKey: string | null
  ) => {
    if (!catalogueKey) {
      setLineItems((prev) => {
        const next = [...prev];
        next[idx] = {
          ...next[idx],
          product_id: null,
          item_name: '',
          unit_price: 0,
          uom: next[idx].uom || 'ea',
          primary_image_url: null,
        };
        return next;
      });
      setLineCatalogueKeys((prev) => {
        const next = [...prev];
        while (next.length <= idx) next.push(null);
        next[idx] = null;
        return next;
      });
      return;
    }
    const item = supplierCatalogue.find((c) => c.key === catalogueKey);
    if (!item) return;
    setLineItems((prev) => {
      const next = [...prev];
      next[idx] = {
        ...next[idx],
        product_id: item.seller_product_id,
        sku: item.sku,
        item_name: item.product_name,
        unit_price: Number(item.unit_price) || 0,
        uom: item.uom || next[idx].uom || 'ea',
        primary_image_url: item.primary_image_url || null,
      };
      return next;
    });
    setLineCatalogueKeys((prev) => {
      const next = [...prev];
      while (next.length <= idx) next.push(null);
      next[idx] = catalogueKey;
      return next;
    });
  };

  const addCatalogueLine = (item: SupplierCatalogueItem) => {
    setLineItems((prev) => {
      const emptyIdx = prev.findIndex((i) => !i.item_name && !i.unit_price);
      const row: PoLineItem = {
        product_id: item.seller_product_id,
        sku: item.sku,
        item_name: item.product_name,
        quantity: 1,
        unit_price: Number(item.unit_price) || 0,
        uom: item.uom || 'ea',
        primary_image_url: item.primary_image_url || null,
      };
      if (emptyIdx >= 0) {
        const next = [...prev];
        next[emptyIdx] = row;
        setLineCatalogueKeys((keys) => {
          const k = [...keys];
          while (k.length <= emptyIdx) k.push(null);
          k[emptyIdx] = item.key;
          return k;
        });
        return next;
      }
      setLineCatalogueKeys((keys) => [...keys, item.key]);
      return [...prev, row];
    });
    toast.success(
      item.source === 'agreement'
        ? `Added ${item.product_name} at agreed list price`
        : item.source === 'buyer_inventory'
          ? `Added ${item.product_name} from your inventory`
          : `Added ${item.product_name} from supplier catalogue`
    );
  };

  // Load manufacturing cost objects for PO allocation pickers
  useEffect(() => {
    if (!companyId) return;
    let cancelled = false;
    void (async () => {
      try {
        const qs = `companyId=${companyId}`;
        const [buR, wcR, wsR, asR] = await Promise.all([
          fetch(`/api/manufacturing/business-units?${qs}`),
          fetch(`/api/manufacturing/work-centers?${qs}`),
          fetch(`/api/manufacturing/work-stations?${qs}`),
          fetch(`/api/manufacturing/assets?${qs}`),
        ]);
        const [buJ, wcJ, wsJ, asJ] = await Promise.all([
          buR.json().catch(() => ({})),
          wcR.json().catch(() => ({})),
          wsR.json().catch(() => ({})),
          asR.json().catch(() => ({})),
        ]);
        if (cancelled) return;
        const mapOpts = (
          rows: Array<Record<string, unknown>> | undefined
        ): CostOption[] =>
          (rows || [])
            .map((r) => ({
              id: Number(r.id),
              code: r.code != null ? String(r.code) : null,
              name: String(r.name || r.code || `#${r.id}`),
            }))
            .filter((o) => Number.isFinite(o.id) && o.id > 0);
        setCostBus(mapOpts(buJ.businessUnits));
        setCostWcs(mapOpts(wcJ.workCenters));
        setCostWss(mapOpts(wsJ.workStations));
        setCostAssets(mapOpts(asJ.assets));
        setCostStructureLoaded(true);
      } catch {
        if (!cancelled) setCostStructureLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [companyId]);

  const load = useCallback(async () => {
    if (!fixturePo && !ready) return;
    if (!privyUserId && !fixturePo) {
      // Session settled with no user — do not leave the spinner up.
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [bookRes, poRes, settingsRes] = await Promise.all([
        fetch(`/api/suppliers?companyId=${companyId}`),
        fetch(
          `/api/suppliers/purchase-orders?companyId=${companyId}&privyUserId=${encodeURIComponent(privyUserId || '')}`
        ),
        fetch(
          `/api/business/settings?companyId=${companyId}&privyUserId=${encodeURIComponent(privyUserId || '')}`
        ).catch(() => null),
      ]);
      const book = await bookRes.json();
      const pos = await poRes.json();
      if (settingsRes && settingsRes.ok) {
        try {
          const sj = await settingsRes.json();
          const { resolvePaymentTermsConfig } = await import(
            '@/lib/business/types'
          );
          const cfg = resolvePaymentTermsConfig(sj.settings || {});
          setPaymentTermsOptions(cfg.options);
          setPaymentTerms((prev) =>
            supplierTermsPinned.current || cfg.options.includes(prev)
              ? prev
              : cfg.defaultTerms
          );
        } catch {
          /* soft */
        }
      }
      const list = (book.suppliers || []) as BookSupplier[];
      // Full book (except blocked) — unlinked still get free-text POs + invite-from-PO
      const filtered = list.filter((s) => String(s.status || '') !== 'blocked');
      setSuppliers(filtered);
      // Preselect from ?supplierId= (network Raise PO) or ?peer= platform profile
      if (preselectSupplierId && filtered.some((s) => s.id === preselectSupplierId)) {
        setSelectedSrmId(preselectSupplierId);
        applySupplierTerms(filtered.find((s) => s.id === preselectSupplierId));
        setTab('create');
      } else if (peerProfileId) {
        const byPeer = filtered.find(
          (s) => Number(s.linked_profile_id) === peerProfileId
        );
        if (byPeer) {
          setSelectedSrmId(byPeer.id);
          applySupplierTerms(byPeer);
          setTab('create');
        }
      }
      // Catalogue / market handoff: prefill first line from listing title
      if (listingTitle) {
        setDescription(`PO from marketplace: ${listingTitle}`);
        setLineItems([
          {
            product_id: null,
            item_name: listingTitle.slice(0, 120),
            quantity: 1,
            unit_price: 0,
            uom: 'ea',
          },
        ]);
        setTab('create');
        toast.message('Listing prefilled — set qty, price, then create PO');
      }
      if (fromListingId && companyId) {
        try {
          const lr = await fetch(
            `/api/marketplace/listings?companyId=${companyId}&mode=browse`
          );
          if (lr.ok) {
            const lj = await lr.json();
            const listing = (lj.listings || []).find(
              (x: { id?: number }) => Number(x.id) === fromListingId
            );
            if (listing) {
              setDescription(
                `Marketplace listing #${fromListingId}: ${listing.title || ''}`
              );
              setLineItems([
                {
                  product_id: listing.product_id
                    ? Number(listing.product_id)
                    : null,
                  item_name: String(listing.title || listingTitle || 'Item').slice(
                    0,
                    120
                  ),
                  quantity: Number(listing.min_order_qty || 1) || 1,
                  unit_price: Number(listing.unit_price || 0) || 0,
                  uom: String(listing.uom || 'ea'),
                },
              ]);
              if (listing.currency) setPoCurrency(String(listing.currency));
              setTab('create');
            }
          }
        } catch {
          /* soft */
        }
      }
      if (!poRes.ok) toast.error(pos.error || 'Failed to load POs');
      setPurchaseOrders(pos.purchaseOrders || []);
      setCounts(pos.counts || counts);
    } finally {
      setLoading(false);
    }
  }, [companyId, privyUserId, preselectSupplierId, peerProfileId, fromListingId, listingTitle, ready, fixturePo]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!focusPo) return;
    setTab('pipeline');
    setPipelineQuery(focusPo);
  }, [focusPo]);

  useEffect(() => {
    setSupplierWallet('');
  }, [selectedSupplier?.id]);

  // Surface writeContract errors
  useEffect(() => {
    if (!isWriteError || !writeError) return;
    const msg = writeError.message || 'Wallet transaction failed';
    if (writeErrorToastedRef.current === msg) return;
    writeErrorToastedRef.current = msg;
    toast.error(msg);
  }, [isWriteError, writeError]);

  const amountInEth = (zar: number) => {
    const o = escrowEthOverride.trim();
    if (o && Number.isFinite(Number(o)) && Number(o) > 0) {
      return Number(o).toFixed(6);
    }
    return fiatToEthString(zar, ETH_RATE_ZAR);
  };

  const persistEscrowLink = useCallback(
    async (link: PendingEscrowLink) => {
      if (!privyUserId) {
        setLinkError('Sign in required');
        setPendingLink(link);
        return;
      }
      if (!publicClient) {
        setLinkError('Wallet public client not ready — retry in a moment');
        setPendingLink(link);
        return;
      }

      setLinking(true);
      setLinkError(null);
      setPendingLink(link);

      try {
        const receipt = await publicClient.getTransactionReceipt({ hash: link.txHash });
        let poIdOnChain: number | string | null = null;

        if (link.kind === 'create') {
          const parsedLogs = parseEventLogs({
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            abi: POEscrowV2ABI.abi as any,
            eventName: 'PO_Created',
            logs: receipt.logs,
          });
          if (parsedLogs.length > 0) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const eventArgs = (parsedLogs[0] as any).args;
            const parsed = Number(eventArgs?.poId ?? eventArgs?.[0]);
            if (Number.isFinite(parsed) && parsed > 0) poIdOnChain = parsed;
          }
        }

        // After event parse, poIdOnChain is number | null only
        if (poIdOnChain == null && link.onchainPoId != null && link.onchainPoId !== '') {
          poIdOnChain = link.onchainPoId;
        }

        if (poIdOnChain == null || !/^[1-9]\d*$/.test(String(poIdOnChain))) {
          throw new Error(
            link.kind === 'create'
              ? 'Could not parse on-chain PO id from receipt (PO_Created). Use Retry after confirm.'
              : 'Missing on-chain PO id for fund/ship/release.'
          );
        }

        const json = await withAuthJson<{ error?: string }>(
          `/api/suppliers/purchase-orders/${link.supabasePoId}/onchain`,
          {
            method: 'POST',
            jsonBody: {
              onchain_tx: link.txHash,
              onchain_po_id: poIdOnChain,
              supplier_wallet: link.supplierWallet || undefined,
              kind: link.kind,
            },
          }
        );
        if (json.error) throw new Error(json.error || 'Failed to save on-chain refs');

        toast.success(
          link.kind === 'create'
            ? `Escrow created & linked (chain PO #${poIdOnChain})`
            : link.kind === 'fund'
              ? `Escrow funded (chain PO #${poIdOnChain})`
              : link.kind === 'ship'
                ? `Marked shipped on-chain (PO #${poIdOnChain})`
                : `Delivery confirmed — supplier paid (chain PO #${poIdOnChain})`
        );
        setPendingLink(null);
        setLinkError(null);
        pendingSubmitRef.current = null;
        resetWrite();
        await load();
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : 'Failed to link on-chain PO';
        setLinkError(msg);
        setPendingLink(link);
        toast.error(msg);
      } finally {
        setLinking(false);
      }
    },
    [companyId, privyUserId, publicClient, load, resetWrite]
  );

  useEffect(() => {
    if (!isConfirmed || !txHash) return;
    if (autoLinkDoneForHashRef.current === txHash) return;
    const submit = pendingSubmitRef.current;
    if (!submit) return;
    autoLinkDoneForHashRef.current = txHash;
    void persistEscrowLink({
      supabasePoId: submit.supabasePoId,
      txHash,
      supplierWallet: submit.supplierWallet,
      onchainPoId: submit.onchainPoId,
      kind: submit.kind,
    });
  }, [isConfirmed, txHash, persistEscrowLink]);

  const submitCreateOnchain = (supabasePoId: number, wallet: string, amountZar: number) => {
    const eth = amountInEth(amountZar);
    const metadataURI = `https://supplieradvisor.com/po/${supabasePoId}`;
    setLinkError(null);
    autoLinkDoneForHashRef.current = null;
    writeErrorToastedRef.current = null;
    pendingSubmitRef.current = {
      supabasePoId,
      supplierWallet: wallet,
      onchainPoId: null,
      kind: 'create',
    };
    writeContract(
      {
        address: PO_ESCROW_ADDRESS,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        abi: POEscrowV2ABI.abi as any,
        functionName: 'createPO',
        args: [wallet as `0x${string}`, parseEther(eth), metadataURI],
      },
      {
        onError: (err) => {
          pendingSubmitRef.current = null;
          autoLinkDoneForHashRef.current = null;
          toast.error(
            `createPO failed: ${err?.message || 'rejected'}. Off-chain PO #${supabasePoId} remains — create escrow later.`
          );
        },
      }
    );
  };

  const submitFundOnchain = (po: PurchaseOrder) => {
    if (!po.onchain_po_id) {
      toast.error('Create escrow first');
      return;
    }
    if (!connectedWallet) {
      toast.error('Connect wallet to fund escrow');
      return;
    }
    const eth = amountInEth(Number(po.total_amount || 0));
    setLinkError(null);
    autoLinkDoneForHashRef.current = null;
    pendingSubmitRef.current = {
      supabasePoId: po.id,
      supplierWallet: po.supplier_wallet || null,
      onchainPoId: po.onchain_po_id,
      kind: 'fund',
    };
    writeContract(
      {
        address: PO_ESCROW_ADDRESS,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        abi: POEscrowV2ABI.abi as any,
        functionName: 'fundPO',
        args: [BigInt(String(po.onchain_po_id))],
        value: parseEther(eth),
      },
      {
        onError: (err) => {
          pendingSubmitRef.current = null;
          toast.error(`fundPO failed: ${err?.message || 'rejected'}`);
        },
      }
    );
  };

  /** Supplier wallet must call markShipped before buyer can confirmDelivery */
  const submitShipOnchain = (po: PurchaseOrder) => {
    if (!po.onchain_po_id) {
      toast.error('No on-chain PO to mark shipped');
      return;
    }
    if (!connectedWallet) {
      toast.error('Connect the supplier wallet to mark shipped');
      return;
    }
    setLinkError(null);
    autoLinkDoneForHashRef.current = null;
    pendingSubmitRef.current = {
      supabasePoId: po.id,
      supplierWallet: po.supplier_wallet || connectedWallet,
      onchainPoId: po.onchain_po_id,
      kind: 'ship',
    };
    writeContract(
      {
        address: PO_ESCROW_ADDRESS,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        abi: POEscrowV2ABI.abi as any,
        functionName: 'markShipped',
        args: [BigInt(String(po.onchain_po_id))],
      },
      {
        onError: (err) => {
          pendingSubmitRef.current = null;
          toast.error(
            `markShipped failed: ${err?.message || 'rejected'}. Must be the supplier address on-chain.`
          );
        },
      }
    );
  };

  /** Buyer confirmDelivery — releases escrowed ETH to supplier (Hardhat POEscrowV2) */
  const submitReleaseOnchain = (po: PurchaseOrder) => {
    if (!po.onchain_po_id) {
      toast.error('No on-chain PO to confirm');
      return;
    }
    if (!connectedWallet) {
      toast.error('Connect buyer wallet to confirm delivery & release');
      return;
    }
    setLinkError(null);
    autoLinkDoneForHashRef.current = null;
    pendingSubmitRef.current = {
      supabasePoId: po.id,
      supplierWallet: po.supplier_wallet || null,
      onchainPoId: po.onchain_po_id,
      kind: 'release',
    };
    writeContract(
      {
        address: PO_ESCROW_ADDRESS,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        abi: POEscrowV2ABI.abi as any,
        functionName: 'confirmDelivery',
        args: [BigInt(String(po.onchain_po_id))],
      },
      {
        onError: (err) => {
          pendingSubmitRef.current = null;
          toast.error(
            `confirmDelivery failed: ${err?.message || 'rejected'}. Supplier must markShipped first.`
          );
        },
      }
    );
  };

  /**
   * Raise PO. Pass `mode: 'standard' | 'escrow'` to force path (avoids React state race).
   * Drafts are always standard off-chain records (no createPO tx).
   */
  const handleAddAndInviteSupplier = async () => {
    const name = newSupplier.trading_name.trim();
    const email = newSupplier.contact_email.trim().toLowerCase();
    if (!name) {
      toast.error('Supplier trading name is required');
      return;
    }
    if (newSupplier.sendInvite && !email) {
      toast.error('Email is required to send an invite');
      return;
    }
    if (!privyUserId) {
      toast.error('Sign in required');
      return;
    }
    setAddingSupplier(true);
    try {
      let supplierId: number | null = null;
      if (newSupplier.sendInvite && email) {
        const res = await withAuth('/api/suppliers/invites', {
          method: 'POST',
          jsonBody: {
            trading_name: name,
            contact_email: email,
            contact_name: newSupplier.contact_name || null,
            contact_phone: newSupplier.contact_phone || null,
            payment_terms: paymentTerms || null,
          },
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Invite failed');
        supplierId = Number(
          data.supplierId ?? data.supplier_id ?? data.supplier?.id ?? data.srm_supplier_id
        );
        toast.success(`Invited ${name} — they can claim and connect`);
      } else {
        const res = await withAuth('/api/suppliers', {
          method: 'POST',
          jsonBody: {
            trading_name: name,
            email: email || null,
            contact_name: newSupplier.contact_name || null,
            phone: newSupplier.contact_phone || null,
            payment_terms: paymentTerms || null,
          },
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not add supplier');
        supplierId = Number(data.supplier?.id ?? data.id ?? data.supplierId);
        toast.success(`Added ${name} to your supplier book`);
      }
      if (supplierId && Number.isFinite(supplierId) && paymentTerms) {
        const termsRes = await withAuth('/api/suppliers', {
          method: 'PATCH',
          jsonBody: { id: supplierId, payment_terms: paymentTerms },
        });
        if (!termsRes.ok) {
          toast.message('Supplier added. Payment terms were not saved on the book.');
        }
      }
      await load();
      if (supplierId && Number.isFinite(supplierId)) {
        setSelectedSrmId(supplierId);
      }
      setShowAddSupplier(false);
      setNewSupplier({
        trading_name: '',
        contact_email: '',
        contact_name: '',
        contact_phone: '',
        sendInvite: true,
      });
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : 'Failed to add supplier');
    } finally {
      setAddingSupplier(false);
    }
  };

  const handleRaisePO = async (
    asDraft = false,
    opts?: { mode?: 'standard' | 'escrow'; email?: boolean }
  ) => {
    if (!privyUserId) {
      toast.error('Sign in required');
      return;
    }
    if (!selectedSrmId || !selectedSupplier) {
      toast.error('Select a supplier — or add & invite a new one below');
      return;
    }
    if (orderKind === 'call_off' && !parentHubPoId) {
      toast.error('Select a hub order to call off against');
      return;
    }
    const mode = opts?.mode ?? (useEscrow ? 'escrow' : 'standard');
    // Hub orders are commitments — no on-chain escrow on the hub itself
    const wantEscrow =
      orderKind !== 'hub' &&
      escrowEnabled &&
      mode === 'escrow' &&
      !asDraft;
    if (orderKind === 'hub' && mode === 'escrow') {
      toast.message('Hub orders are off-chain; use call-offs for escrow settlement');
    }
    if (!selectedSupplier.linked_profile_id && wantEscrow) {
      toast.error(
        'Escrow needs a platform-linked supplier. Invite them first, or raise a standard PO.'
      );
      return;
    }
    const validItems = lineItems.filter((i) => i.item_name.trim());
    if (!validItems.length) {
      toast.error('Add at least one line item');
      return;
    }
    if (wantEscrow && !connectedWallet) {
      toast.error('Connect wallet for on-chain escrow');
      return;
    }

    setSaving(true);
    try {
      const res = await withAuth('/api/suppliers/purchase-orders', {
        method: 'POST',
        jsonBody: {
          srmSupplierId: selectedSrmId,
          supplierProfileId: selectedSupplier.linked_profile_id || null,
          supplier_name: selectedSupplier.trading_name || null,
          items: validItems,
          vatRate: wantEscrow ? 0 : poVatRate,
          description,
          promised_date: promisedDate || null,
          payment_terms: paymentTerms || null,
          currency: poCurrency || 'ZAR',
          useEscrow: wantEscrow,
          status: asDraft || opts?.email ? 'draft' : 'sent',
          business_unit_id: costBuId,
          work_center_id: costWcId,
          work_station_id: costWsId,
          asset_id: costAssetId,
          cost_category: costCategory || 'materials',
          order_kind: orderKind,
          parent_po_id: orderKind === 'call_off' ? parentHubPoId : null,
          call_off_window_months:
            orderKind === 'hub' ? callOffWindowMonths : undefined,
          related_invoice_number: relatedInvoiceNumber.trim() || null,
        },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to create PO');

      const po = data.purchaseOrder as PurchaseOrder;
      const costLabel =
        costBuId || costWcId || costWsId || costAssetId
          ? ' · cost centre set'
          : '';
      toast.success(
        asDraft && !opts?.email
          ? `Draft PO #${po.id} saved${costLabel}`
          : wantEscrow
            ? `PO #${po.id} created — confirm escrow in wallet…`
            : orderKind === 'hub'
              ? `Hub order #${po.id} created · ${callOffWindowMonths}mo call-off window${costLabel}`
              : orderKind === 'call_off'
                ? `Call-off #${po.id} sent against hub #${parentHubPoId}${costLabel}`
                : `Standard PO #${po.id} saved${costLabel}`
      );
      if (opts?.email && po?.id) {
        await emailPurchaseOrder(po);
      }
      const { toastGoldenPathFromResponse } = await import(
        '@/lib/onboarding/toast-client'
      );
      toastGoldenPathFromResponse(data);

      if (wantEscrow && po?.id && companyId) {
        const payee =
          po.supplier_wallet && /^0x[a-fA-F0-9]{40}$/.test(po.supplier_wallet)
            ? po.supplier_wallet
            : await fetchOnchainPayeeWallet({
                companyId,
                poId: po.id,
                supplierProfileId: selectedSupplier.linked_profile_id,
                privyUserId,
              });
        submitCreateOnchain(po.id, payee, Number(po.total_amount || totalAmount));
      }

      setDescription('');
      setRelatedInvoiceNumber('');
      setPromisedDate('');
      setLineItems([{ product_id: null, item_name: '', quantity: 1, unit_price: 0, uom: 'ea' }]);
      setLineCatalogueKeys([null]);
      setUseEscrow(false);
      setCostBuId(null);
      setCostWcId(null);
      setCostWsId(null);
      setCostAssetId(null);
      setCostCategory('materials');
      setTab('pipeline');
      await load();
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : 'Failed');
    } finally {
      setSaving(false);
    }
  };

  const patchPo = async (id: number, body: Record<string, unknown>) => {
    setBusyId(id);
    try {
      const res = await withAuth('/api/suppliers/purchase-orders', {
        method: 'PATCH',
        jsonBody: { id, ...body },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Update failed');
      const books = data.acceptBooks as {
        cogsApplied?: number;
        inventoryJournalId?: number;
        invoiceNumbers?: string[];
        skipped?: boolean;
        error?: string;
      } | undefined;
      const cogsToast =
        books?.cogsApplied && books.cogsApplied > 0
          ? `COGS R ${Math.round(books.cogsApplied).toLocaleString('en-ZA')}${
              books.invoiceNumbers?.length
                ? ` on ${books.invoiceNumbers.join(', ')}`
                : ''
            }`
          : books?.inventoryJournalId
            ? 'inventory and supplier AP posted'
            : null;
      if (body.action === 'post_accept_books') {
        toast.success(cogsToast ? `Posted · ${cogsToast}` : 'Books already posted');
      } else if (body.status && body.status !== 'completed') {
        if (body.status === 'accepted' && cogsToast) {
          toast.success(`PO accepted · ${cogsToast}`);
        } else {
          toast.success(`PO → ${body.status}`);
        }
      } else if (!body.status) {
        toast.success('PO updated');
      }
      await load();
      return data as {
        purchaseOrder: PurchaseOrder;
        inventoryReceive?: {
          ok?: boolean;
          alreadyReceived?: boolean;
          receivedLines?: number;
          qtyTotal?: number;
          createdProducts?: number;
          warnings?: string[];
        };
      };
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : 'Failed');
      return null;
    } finally {
      setBusyId(null);
    }
  };

  // Goods receipt: actual qty per line, lots, warehouse, variance (PoReceiveDialog)
  const [receivePo, setReceivePo] = useState<PurchaseOrder | null>(null);
  const receiveToStock = (po: PurchaseOrder) => {
    setReceivePo(po);
  };

  const openDelivery = (po: PurchaseOrder) => {
    const orderQty =
      Number(po.order_quantity) ||
      (po.items || []).reduce((s, i) => s + Number(i.quantity || 0), 0);
    setDeliveryForm({
      actual_delivery_date: new Date().toISOString().slice(0, 10),
      delivered_quantity: orderQty,
      damaged_quantity: 0,
      promised_date: po.promised_date || '',
    });
    setDeliveryPo(po);
  };

  const deliveryOtifPreview = useMemo(() => {
    if (!deliveryPo) return null;
    const orderQty =
      Number(deliveryPo.order_quantity) ||
      (deliveryPo.items || []).reduce((s, i) => s + Number(i.quantity || 0), 0) ||
      0;
    const delivered = Number(deliveryForm.delivered_quantity) || 0;
    const damaged = Number(deliveryForm.damaged_quantity) || 0;
    const promised = deliveryForm.promised_date || deliveryPo.promised_date || '';
    const actual = deliveryForm.actual_delivery_date || '';
    const onTime =
      !promised || !actual
        ? null
        : new Date(actual + 'T12:00:00') <= new Date(promised + 'T23:59:59');
    const inFull = orderQty > 0 ? delivered >= orderQty : delivered > 0;
    const errorFree = delivered > 0 ? damaged <= 0 : null;
    return { onTime, inFull, errorFree, orderQty, delivered, damaged };
  }, [deliveryPo, deliveryForm]);

  const submitDelivery = async (opts?: { rateAfter?: boolean }) => {
    if (!deliveryPo) return;
    if (!deliveryForm.actual_delivery_date) {
      toast.error('Actual delivery date is required for OTIFEF');
      return;
    }
    if (
      !Number.isFinite(Number(deliveryForm.delivered_quantity)) ||
      Number(deliveryForm.delivered_quantity) < 0
    ) {
      toast.error('Enter delivered quantity (use 0 if nothing arrived)');
      return;
    }
    const rateeId =
      Number(deliveryPo.supplier_profile_id || deliveryPo.supplier_id) || null;
    const poId = deliveryPo.id;
    const orderQty =
      Number(deliveryPo.order_quantity) ||
      (deliveryPo.items || []).reduce((s, i) => s + Number(i.quantity || 0), 0);
    const updated = await patchPo(poId, {
      status: 'completed',
      actual_delivery_date: deliveryForm.actual_delivery_date,
      delivered_quantity: deliveryForm.delivered_quantity,
      damaged_quantity: deliveryForm.damaged_quantity,
      promised_date: deliveryForm.promised_date || deliveryPo.promised_date,
      order_quantity: orderQty,
    });
    if (updated) {
      setDeliveryPo(null);
      // Stock is no longer posted on complete: capture the goods receipt next.
      if (!inventoryReceived(deliveryPo)) setReceivePo(updated.purchaseOrder || deliveryPo);
      const bits: string[] = [];
      if (deliveryOtifPreview) {
        if (deliveryOtifPreview.onTime != null) {
          bits.push(deliveryOtifPreview.onTime ? 'On-time' : 'Late');
        }
        bits.push(deliveryOtifPreview.inFull ? 'In-full' : 'Short');
        if (deliveryOtifPreview.errorFree != null) {
          bits.push(deliveryOtifPreview.errorFree ? 'Error-free' : 'Damaged');
        }
      }
      bits.push(inventoryReceived(deliveryPo) ? 'Stock received' : 'Goods receipt next');
      const otifLabel = bits.length ? bits.join(' · ') : 'OTIFEF recorded';
      const rateHref = rateeId
        ? `/dashboard/suppliers/ratings?ratee=${rateeId}&fromPo=${poId}`
        : '/dashboard/suppliers/ratings';
      if (opts?.rateAfter && rateeId) {
        toast.success(`${otifLabel} — rate this supplier to close the trust loop`);
        window.location.href = rateHref;
      } else {
        toast.message(otifLabel, {
          description: rateeId
            ? 'Next: rate this supplier · capture goods received for stock'
            : 'View Performance for OTIFEF scorecards',
          action: rateeId
            ? {
                label: 'Rate now',
                onClick: () => {
                  window.location.href = rateHref;
                },
              }
            : undefined,
        });
      }
    }
  };

  const resolvePoSupplier = (po: PurchaseOrder): BookSupplier | null => {
    const metaSrm = Number(
      po.metadata && typeof po.metadata === 'object'
        ? (po.metadata as Record<string, unknown>).srm_supplier_id
        : 0
    );
    if (metaSrm > 0) {
      const byMeta = suppliers.find((s) => Number(s.id) === metaSrm);
      if (byMeta) return byMeta;
    }
    if (po.supplier_id) {
      const byId = suppliers.find((s) => Number(s.id) === Number(po.supplier_id));
      if (byId) return byId;
    }
    if (po.supplier_profile_id) {
      const byProfile = suppliers.find(
        (s) => Number(s.linked_profile_id) === Number(po.supplier_profile_id)
      );
      if (byProfile) return byProfile;
    }
    return null;
  };

  const resolvePoEmail = (po: PurchaseOrder): string => {
    const fromPo = String(po.supplier_email || '').trim();
    if (fromPo.includes('@')) return fromPo;
    const sup = resolvePoSupplier(po);
    return String(sup?.email || '').trim();
  };

  const resolvePoPhone = (po: PurchaseOrder): string | null => {
    const fromPo = String(po.supplier_phone || '').trim();
    if (fromPo) return fromPo;
    const sup = resolvePoSupplier(po);
    return String(sup?.phone || '').trim() || null;
  };

  const buildPoWhatsAppText = (po: PurchaseOrder): string => {
    const sup = resolvePoSupplier(po);
    const items = Array.isArray(po.items) ? po.items : [];
    const lineSummary = items
      .filter((l) => l?.item_name)
      .slice(0, 10)
      .map((l) => {
        const qty = Number(l.quantity || 0);
        const uom = l.uom ? ` ${l.uom}` : '';
        const price = Number(l.unit_price || 0);
        return `${l.item_name} × ${qty}${uom} @ R${price.toLocaleString()}`;
      });
    return purchaseOrderWhatsAppText({
      poId: po.id,
      supplierName: po.supplier_name || sup?.trading_name || null,
      contactName:
        po.supplier_contact_name || sup?.contact_name || null,
      amount: Number(po.total_amount || 0),
      currency: po.currency || 'ZAR',
      status: po.status || null,
      promisedDate: po.promised_date || null,
      description: po.description || null,
      lineSummary,
    });
  };

  const emailPurchaseOrder = async (po: PurchaseOrder) => {
    const to = resolvePoEmail(po);
    if (!to.includes('@')) {
      toast.error(
        'Add an email on the supplier profile, then tap Email PO. You will be copied.'
      );
      return;
    }
    setBusyId(po.id);
    try {
      const res = await withAuth('/api/suppliers/purchase-orders/send', {
        method: 'POST',
        jsonBody: {
          id: po.id,
          to,
          ccMe: true,
        },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          (data as { error?: string; hint?: string }).error ||
            (data as { hint?: string }).hint ||
            'Failed to email purchase order'
        );
      }
      const cc = Array.isArray((data as { cc?: string[] }).cc)
        ? (data as { cc: string[] }).cc
        : [];
      toast.success(
        cc.length
          ? `Purchase order emailed to ${to} (you were copied)`
          : `Purchase order emailed to ${to}`
      );
      await load();
    } catch (e: unknown) {
      toast.error(
        e instanceof Error ? e.message : 'Failed to email purchase order'
      );
    } finally {
      setBusyId(null);
    }
  };

  const downloadPurchaseOrderPdf = async (po: PurchaseOrder) => {
    setBusyId(po.id);
    try {
      const res = await withAuth(
        `/api/suppliers/purchase-orders/pdf?id=${po.id}`
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(
          (data as { error?: string }).error || 'Could not download PDF'
        );
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `PO-${po.po_number || po.id}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : 'Could not download PDF');
    } finally {
      setBusyId(null);
    }
  };

  /** Buyer-facing next step for pipeline cards */
  function buyerNextStep(po: PurchaseOrder): {
    title: string;
    body: string;
    tone: 'amber' | 'sky' | 'emerald' | 'slate';
  } | null {
    const st = String(po.status || '').toLowerCase();
    if (st === 'draft') {
      return {
        title: 'Next: Email this purchase order',
        body: 'Suppliers cannot see drafts. Email the PO (you will be copied) — this is an order, not an invoice.',
        tone: 'slate',
      };
    }
    if (st === 'sent') {
      return {
        title: 'Next: Wait for supplier accept — or mark accepted',
        body: 'New POs post inventory (1140) and supplier AP when goods are received, at the received qty × PO unit cost. Older POs keep their accept-time posting.',
        tone: 'amber',
      };
    }
    if (st === 'accepted') {
      if (inventoryReceived(po)) {
        return {
          title: 'Next: Create supplier invoice',
          body: 'Stock is in. Raise a buyer AP bill for this PO — not a customer invoice.',
          tone: 'emerald',
        };
      }
      return {
        title: 'Next: Receive into stock',
        body: 'Capture what actually arrived (qty, lots, warehouse). Partial receipts are fine. Each receipt posts 1140 for new POs; older POs keep their single accept-time journal.',
        tone: 'sky',
      };
    }
    if (st === 'funded') {
      return {
        title: 'Next: Escrow funded — ship then confirm',
        body: 'Supplier marks shipped on-chain; you confirm delivery to release. Also capture OTIFEF and the goods receipt when goods arrive.',
        tone: 'sky',
      };
    }
    if (st === 'invoiced') {
      if (po.invoice_shared === false) {
        return {
          title: 'Next: Awaiting supplier to share invoice',
          body: 'Supplier raised an invoice but has not shared it yet. Track the PO and record OTIFEF when goods arrive.',
          tone: 'amber',
        };
      }
      return {
        title: 'Next: Supplier invoiced — open invoice, receive + rate',
        body: po.invoice_number
          ? `Invoice ${po.invoice_number} is shared. When goods arrive, capture OTIFEF then rate.`
          : 'Invoice is available in Shared documents. When goods arrive, capture OTIFEF then rate.',
        tone: 'amber',
      };
    }
    if (st === 'completed' || st === 'paid') {
      const meta =
        po.metadata && typeof po.metadata === 'object'
          ? (po.metadata as { inventory_received_at?: string })
          : null;
      if (!meta?.inventory_received_at && !inventoryReceived(po)) {
        return {
          title: 'Next: Receive into stock',
          body: 'Delivery recorded — capture the goods receipt (actual qty, lots) to post stock.',
          tone: 'amber',
        };
      }
      return {
        title: 'Next: Rate supplier',
        body: 'Peer stars + OTIFEF build network trust for this trade.',
        tone: 'emerald',
      };
    }
    return null;
  }

  function inventoryReceived(po: PurchaseOrder): boolean {
    const meta =
      po.metadata && typeof po.metadata === 'object'
        ? (po.metadata as { inventory_received_at?: string; receipt_status?: string })
        : null;
    if (['received', 'over_received', 'closed_short'].includes(String(meta?.receipt_status || ''))) return true;
    if (['received', 'over_received', 'closed_short'].includes(String(po.status || ''))) return true;
    return Boolean(meta?.inventory_received_at);
  }

  function poDeliveryLabel(po: PurchaseOrder): string {
    const meta =
      po.metadata && typeof po.metadata === 'object'
        ? (po.metadata as { requested_promised_date?: unknown })
        : {};
    const requested = String(meta.requested_promised_date || '').slice(0, 10);
    const confirmed = String(po.promised_date || '').slice(0, 10);
    const actual = String(po.actual_delivery_date || '').slice(0, 10);
    const bits: string[] = [];
    if (requested && confirmed && requested !== confirmed) {
      bits.push(`requested ${requested}`, `confirmed ${confirmed}`);
    } else if (confirmed) bits.push(`promised ${confirmed}`);
    if (actual) bits.push(`dispatched ${actual}`);
    return bits.length ? ` · ${bits.join(' · ')}` : '';
  }

  function poDisplayLots(po: PurchaseOrder): Array<{
    batch_number?: string;
    manufactured_date?: string;
    expiry_date?: string;
    qty?: number;
  }> {
    const meta =
      po.metadata && typeof po.metadata === 'object'
        ? (po.metadata as {
            order_lots?: unknown;
            received_lots?: unknown;
          })
        : {};
    const a = Array.isArray(meta.order_lots) ? meta.order_lots : [];
    const b = Array.isArray(meta.received_lots) ? meta.received_lots : [];
    return (a.length ? a : b) as Array<{
      batch_number?: string;
      manufactured_date?: string;
      expiry_date?: string;
      qty?: number;
    }>;
  }

  function resolveInvoiceId(po: PurchaseOrder): number | null {
    const col = Number(po.invoice_id);
    if (Number.isFinite(col) && col > 0) return col;
    const meta =
      po.metadata && typeof po.metadata === 'object'
        ? (po.metadata as { invoice_id?: unknown })
        : null;
    const fromMeta = Number(meta?.invoice_id);
    if (Number.isFinite(fromMeta) && fromMeta > 0) return fromMeta;
    return null;
  }

  const filtered = useMemo(() => {
    if (filter === 'open') {
      return purchaseOrders.filter((p) =>
        ['draft', 'sent', 'accepted', 'funded', 'invoiced'].includes(
          String(p.status)
        )
      );
    }
    if (filter === 'completed') {
      return purchaseOrders.filter((p) => ['completed', 'paid'].includes(String(p.status)));
    }
    if (filter === 'onchain') {
      return purchaseOrders.filter((p) => p.onchain_po_id != null && p.onchain_po_id !== '');
    }
    return purchaseOrders;
  }, [purchaseOrders, filter]);

  const pipelineRows = useMemo(() => {
    return filtered.filter((p) =>
      matchesQuery(pipelineQuery, [
        p.id,
        p.supplier_name,
        p.status,
        p.description,
        p.po_number,
      ])
    );
  }, [filtered, pipelineQuery]);

  const sepoliaTx = (hash: string) => escrowTxUrl(hash);

  return (
    <SuppliersPage>
    <div className="pb-8">
      <SuppliersHeader
        title="Purchase orders"
        description="Raise a standard purchase order: supplier, lines, promised date. Email the A4 PDF, mark accepted, receive into stock. Escrow, hub orders, and cost centres stay under Advanced."
        action={
          <div className="flex flex-wrap gap-2">
            <span className="inline-flex items-center gap-1.5 text-[10px] font-bold uppercase px-3 py-1.5 rounded-full bg-emerald-100 text-emerald-800">
              <FileText className="w-3 h-3" /> Standard PO
            </span>
            {escrowEnabled && (
              <span className="inline-flex items-center gap-1.5 text-[10px] font-bold uppercase px-3 py-1.5 rounded-full bg-[#00b4d8]/15 text-[#0077b6]">
                <Shield className="w-3 h-3" /> Escrow PO
              </span>
            )}
          </div>
        }
      />

      {escrowEnabled && (advancedOpen || useEscrow) && (
        <div className="mb-6">
          <WalletConnectBar />
          <p className="text-[11px] text-neutral-500 mt-2">
            Wallet is only required for escrow POs. Standard POs work without a wallet.
          </p>
        </div>
      )}

      {/* KPI strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 mb-6">
        {[
          { k: 'total', label: 'All POs', n: counts.total },
          { k: 'open', label: 'Open', n: counts.open },
          { k: 'completed', label: 'Completed', n: counts.completed },
          { k: 'onchain', label: 'On-chain', n: counts.onchain },
          { k: 'draft', label: 'Drafts', n: counts.draft },
          { k: 'cancelled', label: 'Cancelled', n: counts.cancelled },
        ].map((c) => (
          <div key={c.k} className="bg-white border rounded-2xl px-3 py-3">
            <div className="text-2xl font-black tracking-tight">{loading ? '—' : c.n}</div>
            <div className="text-[11px] text-neutral-500">{c.label}</div>
          </div>
        ))}
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-1 p-1 bg-neutral-100 rounded-2xl mb-6 w-fit">
        {(
          [
            ['create', 'Raise PO'],
            ['pipeline', 'Pipeline'],
            ['guide', 'Process guide'],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => setTab(k)}
            className={`${srmFocus} rounded-xl px-4 py-2 text-sm font-medium ${
              tab === k ? 'bg-white text-slate-900 shadow' : 'text-slate-600'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {(isContractPending || isConfirming || linking) && (
        <div className="mb-4 rounded-2xl border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-900 flex items-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin" />
          {isContractPending
            ? 'Confirm transaction in your wallet…'
            : isConfirming
              ? 'Waiting for chain confirmation…'
              : 'Linking on-chain refs…'}
        </div>
      )}

      {pendingLink && (
        <div className="mb-4 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm">
          <div className="font-semibold text-amber-900 mb-1">
            Escrow tx needs linking for PO #{pendingLink.supabasePoId}
          </div>
          {linkError && <p className="text-amber-800 text-xs mb-2">{linkError}</p>}
          <button
            type="button"
            disabled={linking}
            onClick={() => void persistEscrowLink(pendingLink)}
            className="btn-secondary !py-1.5 !px-3 text-xs"
          >
            Retry link
          </button>
        </div>
      )}

      {tab === 'guide' && <PoProcessGuide escrowEnabled={escrowEnabled} />}

      {tab === 'create' && (
        <div className="grid lg:grid-cols-5 gap-6">
          <div className="lg:col-span-3 bg-white border rounded-3xl p-5 sm:p-6 space-y-4">
            <h2 className="font-bold text-lg flex items-center gap-2">
              <Plus className="w-5 h-5 text-[#00b4d8]" /> New purchase order
            </h2>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-neutral-500">
                Standard PO — supplier, lines, promised date. You will be copied on email.
              </p>
              <button
                type="button"
                onClick={() => setAdvancedOpen((v) => !v)}
                className="text-xs font-bold min-h-[44px] px-3 rounded-xl border border-neutral-200 bg-white text-slate-700"
              >
                {advancedOpen ? 'Hide advanced' : 'Advanced'}
              </button>
            </div>
            {(orderKind !== 'standard' ||
              useEscrow ||
              costBuId ||
              costWcId ||
              costWsId ||
              costAssetId) &&
              !advancedOpen && (
                <p className="text-[11px] text-indigo-800">
                  Advanced options are set
                  {orderKind !== 'standard' ? ` · ${orderKind.replace('_', '-')}` : ''}
                  {useEscrow ? ' · escrow' : ''}
                  {costBuId || costWcId || costWsId || costAssetId ? ' · cost' : ''}. Open
                  Advanced to edit.
                </p>
              )}

            {advancedOpen && (
            <div className="rounded-2xl border border-indigo-100 bg-indigo-50/40 p-3.5 space-y-3">
              <div>
                <label className="text-xs font-bold text-indigo-950 uppercase tracking-wide">
                  Order type
                </label>
                <p className="text-[11px] text-indigo-900/70 mt-0.5 leading-relaxed">
                  <strong>Hub order</strong> locks a big production run (e.g. 3-month
                  window). <strong>Call-off</strong> draws partial deliveries against that
                  hub until the quantity or window ends.
                </p>
              </div>
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    { id: 'standard' as const, label: 'Standard', hint: 'One-shot PO' },
                    { id: 'hub' as const, label: 'Hub order', hint: 'Blanket / master' },
                    { id: 'call_off' as const, label: 'Call-off', hint: 'Against hub' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setOrderKind(opt.id);
                      if (opt.id === 'hub') setUseEscrow(false);
                      if (opt.id !== 'call_off') setParentHubPoId(null);
                    }}
                    className={`rounded-xl border px-2.5 py-2.5 text-left transition-all ${
                      orderKind === opt.id
                        ? 'border-indigo-400 bg-white shadow-sm ring-1 ring-indigo-200'
                        : 'border-indigo-100/80 bg-white/70 hover:border-indigo-200'
                    }`}
                  >
                    <div className="text-xs font-bold text-slate-900">{opt.label}</div>
                    <div className="text-[10px] text-neutral-500 mt-0.5">{opt.hint}</div>
                  </button>
                ))}
              </div>
              {orderKind === 'hub' && (
                <div>
                  <label className="text-[11px] font-medium text-indigo-950">
                    Call-off window
                  </label>
                  <select
                    className="input mt-1 w-full !p-2.5 !text-sm bg-white max-w-xs"
                    value={callOffWindowMonths}
                    onChange={(e) => setCallOffWindowMonths(Number(e.target.value))}
                  >
                    <option value={1}>1 month</option>
                    <option value={3}>3 months (typical)</option>
                    <option value={6}>6 months</option>
                    <option value={12}>12 months</option>
                  </select>
                  <p className="text-[10px] text-indigo-900/60 mt-1">
                    Enter full production quantities on the lines below. You will call off
                    smaller shipments against this hub until qty or window is used up.
                  </p>
                </div>
              )}
              {orderKind === 'call_off' && (
                <div className="space-y-2">
                  <label className="text-[11px] font-medium text-indigo-950">
                    Hub order to call off *
                  </label>
                  {openHubOrders.length === 0 ? (
                    <p className="text-xs text-amber-900 bg-amber-50 border border-amber-100 rounded-xl px-3 py-2">
                      No open hub orders with remaining quantity. Create a{' '}
                      <button
                        type="button"
                        className="font-bold underline"
                        onClick={() => setOrderKind('hub')}
                      >
                        hub order
                      </button>{' '}
                      first.
                    </p>
                  ) : (
                    <select
                      className="input mt-0.5 w-full !p-2.5 !text-sm bg-white"
                      value={parentHubPoId ?? ''}
                      onChange={(e) => {
                        const id = e.target.value ? Number(e.target.value) : null;
                        setParentHubPoId(id);
                        const hub = openHubOrders.find((h) => h.id === id);
                        if (hub) {
                          // Prefer same supplier as hub when linked in book
                          const sid = Number(hub.supplier_profile_id || hub.supplier_id);
                          const match = suppliers.find(
                            (s) =>
                              Number(s.linked_profile_id) === sid ||
                              Number(s.id) === Number(hub.metadata?.srm_supplier_id)
                          );
                          if (match) setSelectedSrmId(match.id);
                        }
                      }}
                    >
                      <option value="">Select hub order…</option>
                      {openHubOrders.map((h) => {
                        const rem =
                          h.remaining_quantity != null
                            ? Number(h.remaining_quantity)
                            : Number(h.hub_quantity || h.order_quantity || 0) -
                              Number(h.called_off_quantity || 0);
                        return (
                          <option key={h.id} value={h.id}>
                            Hub #{h.id}
                            {h.supplier_name ? ` · ${h.supplier_name}` : ''} · rem{' '}
                            {rem.toLocaleString()}
                            {h.call_off_window_end
                              ? ` · until ${h.call_off_window_end}`
                              : ''}
                          </option>
                        );
                      })}
                    </select>
                  )}
                  {selectedHub && (
                    <div className="text-[11px] text-indigo-950 bg-white/80 border border-indigo-100 rounded-xl px-3 py-2 space-y-0.5">
                      <p>
                        <strong>Remaining:</strong>{' '}
                        {(
                          selectedHub.remaining_quantity ??
                          Number(selectedHub.hub_quantity || selectedHub.order_quantity || 0) -
                            Number(selectedHub.called_off_quantity || 0)
                        ).toLocaleString()}{' '}
                        of{' '}
                        {Number(
                          selectedHub.hub_quantity || selectedHub.order_quantity || 0
                        ).toLocaleString()}
                      </p>
                      {selectedHub.call_off_window_end && (
                        <p>
                          <strong>Window ends:</strong> {selectedHub.call_off_window_end}
                        </p>
                      )}
                      <p className="text-neutral-500">
                        Enter this call-off’s shipment qty on the lines (must not exceed
                        remaining).
                      </p>
                    </div>
                  )}
                </div>
              )}
            </div>
            )}

            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs font-medium">Supplier (from your book) *</label>
                <button
                  type="button"
                  onClick={() => setShowAddSupplier((v) => !v)}
                  className="text-[11px] font-bold text-[#00b4d8] underline inline-flex items-center gap-1"
                >
                  <Plus className="w-3 h-3" />
                  {showAddSupplier ? 'Hide add form' : 'Supplier not listed? Add & invite'}
                </button>
              </div>
              <select
                className="input mt-1 w-full !p-3 !text-sm"
                value={selectedSrmId ?? ''}
                onChange={(e) => {
                  const id = e.target.value ? Number(e.target.value) : null;
                  setSelectedSrmId(id);
                  applySupplierTerms(suppliers.find((s) => s.id === id));
                }}
              >
                <option value="">Select supplier…</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.trading_name}
                    {!s.linked_profile_id
                      ? ' (book only — order from your inventory)'
                      : s.verified
                        ? ' ✓'
                        : ' · linked'}
                  </option>
                ))}
              </select>
              {suppliers.length === 0 && !showAddSupplier && (
                <p className="text-xs text-neutral-500 mt-1">
                  No suppliers in your book yet. Use <strong>Add & invite</strong> above, or{' '}
                  <Link href="/dashboard/suppliers/discover" className="text-[#00b4d8] underline">
                    discover
                  </Link>{' '}
                  network partners.
                </p>
              )}

              {showAddSupplier && (
                <div className="mt-3 rounded-2xl border border-emerald-200 bg-emerald-50/50 p-4 space-y-3">
                  <div>
                    <p className="text-sm font-bold text-emerald-950">
                      Add & invite supplier
                    </p>
                    <p className="text-[11px] text-emerald-900/70 mt-0.5 leading-relaxed">
                      Creates a row in your supplier book. Optionally email an invite so they
                      claim the profile and unlock catalogue + escrow.
                    </p>
                  </div>
                  <div className="grid sm:grid-cols-2 gap-2">
                    <div className="sm:col-span-2">
                      <label className="text-[11px] font-medium">Trading name *</label>
                      <input
                        className="input mt-0.5 w-full !p-2.5 !text-sm bg-white"
                        value={newSupplier.trading_name}
                        onChange={(e) =>
                          setNewSupplier((s) => ({
                            ...s,
                            trading_name: e.target.value,
                          }))
                        }
                        placeholder="Acme Ingredients (Pty) Ltd"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] font-medium">
                        Contact email {newSupplier.sendInvite ? '*' : ''}
                      </label>
                      <input
                        type="email"
                        className="input mt-0.5 w-full !p-2.5 !text-sm bg-white"
                        value={newSupplier.contact_email}
                        onChange={(e) =>
                          setNewSupplier((s) => ({
                            ...s,
                            contact_email: e.target.value,
                          }))
                        }
                        placeholder="buyer@supplier.com"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] font-medium">Contact name</label>
                      <input
                        className="input mt-0.5 w-full !p-2.5 !text-sm bg-white"
                        value={newSupplier.contact_name}
                        onChange={(e) =>
                          setNewSupplier((s) => ({
                            ...s,
                            contact_name: e.target.value,
                          }))
                        }
                      />
                    </div>
                    <div>
                      <label className="text-[11px] font-medium">Phone</label>
                      <input
                        className="input mt-0.5 w-full !p-2.5 !text-sm bg-white"
                        value={newSupplier.contact_phone}
                        onChange={(e) =>
                          setNewSupplier((s) => ({
                            ...s,
                            contact_phone: e.target.value,
                          }))
                        }
                      />
                    </div>
                    <div className="flex items-center gap-2 sm:col-span-2">
                      <input
                        id="po-send-invite"
                        type="checkbox"
                        checked={newSupplier.sendInvite}
                        onChange={(e) =>
                          setNewSupplier((s) => ({
                            ...s,
                            sendInvite: e.target.checked,
                          }))
                        }
                        className="accent-[#00b4d8]"
                      />
                      <label htmlFor="po-send-invite" className="text-xs text-slate-700">
                        Send platform invite email (recommended)
                      </label>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={addingSupplier}
                      onClick={() => void handleAddAndInviteSupplier()}
                      className="btn-primary !py-2 !px-4 text-xs"
                    >
                      {addingSupplier ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Plus className="w-3.5 h-3.5" />
                      )}
                      {newSupplier.sendInvite
                        ? 'Add & send invite'
                        : 'Add to book only'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowAddSupplier(false)}
                      className="btn-secondary !py-2 !px-3 text-xs"
                    >
                      Cancel
                    </button>
                    <Link
                      href="/dashboard/suppliers/discover"
                      className="text-[11px] font-semibold text-slate-500 underline self-center"
                    >
                      Or discover on network
                    </Link>
                  </div>
                </div>
              )}

              {selectedSupplier && (
                <div className="mt-3 p-3 rounded-2xl border border-[#00b4d8]/20 bg-[#00b4d8]/5">
                  <div className="text-[11px] font-bold uppercase tracking-wider text-[#0077b6] mb-1">
                    {!selectedSupplier.linked_profile_id
                      ? 'Your inventory'
                      : 'Supplier catalogue'}
                    {catalogueLoading
                      ? ' · loading…'
                      : catalogueGroups.unfilteredTotal
                        ? ` · ${catalogueGroups.unfilteredTotal} items`
                        : ''}
                    {catalogueReadiness
                      ? ` · ${catalogueReadiness.label} (${catalogueReadiness.score})`
                      : ''}
                  </div>
                  {catalogueReadiness && (
                    <div className="mb-2">
                      <div className="h-1.5 rounded-full bg-white/80 overflow-hidden border border-[#00b4d8]/20">
                        <div
                          className={`h-full rounded-full transition-all ${
                            catalogueReadiness.level === 'strong'
                              ? 'bg-emerald-500'
                              : catalogueReadiness.level === 'ready'
                                ? 'bg-[#00b4d8]'
                                : catalogueReadiness.level === 'thin'
                                  ? 'bg-amber-400'
                                  : 'bg-rose-400'
                          }`}
                          style={{
                            width: `${Math.max(4, catalogueReadiness.score)}%`,
                          }}
                        />
                      </div>
                      {catalogueReadiness.tips[0] && (
                        <p className="text-[10px] text-slate-600 mt-1">
                          {catalogueReadiness.tips[0]}
                        </p>
                      )}
                    </div>
                  )}
                  <p className="text-[10px] text-neutral-600 mb-2 leading-relaxed">
                    {selectedSupplier.linked_profile_id
                      ? (
                        <>
                          PO lines pull from this supplier’s{' '}
                          <strong>agreed price list</strong> and their published{' '}
                          <strong>inventory</strong>, plus{' '}
                          <strong>your inventory</strong> SKUs. Prices follow PO
                          currency when available. Free-text lines remain below.
                        </>
                      )
                      : (
                        <>
                          This supplier has not accepted yet. Raise the order now
                          from <strong>your inventory catalogue</strong> (or
                          free-text). Invite later to buy from their catalogue
                          and use escrow.
                        </>
                      )}
                  </p>
                  {!selectedSupplier.linked_profile_id && (
                    <div className="text-[11px] text-sky-950 bg-sky-50 border border-sky-100 rounded-xl px-3 py-2 mb-2 space-y-1">
                      <p className="font-bold">Book only — order from your inventory</p>
                      <p>
                        They do not need to accept the invite before you send a
                        standard PO. Pick SKUs below, then Send. Escrow still
                        needs a platform link.
                      </p>
                      <div className="flex flex-wrap gap-2 pt-1">
                        <Link
                          href="/dashboard/inventory/products"
                          className="font-bold text-[#00b4d8] underline"
                        >
                          Inventory products
                        </Link>
                        <Link
                          href="/dashboard/suppliers/invites"
                          className="font-bold text-slate-600 underline"
                        >
                          Invite status
                        </Link>
                      </div>
                    </div>
                  )}
                  {selectedSupplier.linked_profile_id &&
                    !catalogueLoading &&
                    catalogueGroups.supplierTotal === 0 && (
                      <div className="text-[11px] text-amber-900 bg-amber-50 border border-amber-100 rounded-xl px-3 py-2 mb-2 space-y-1">
                        <p className="font-bold">No supplier catalogue yet</p>
                        <p>
                          {catalogueGroups.buyerTotal > 0
                            ? 'They have not published a list — pick from your inventory below, or use free text.'
                            : catalogueWarning ||
                              'Ask the supplier to publish finished goods/services or share a price list with you.'}
                        </p>
                        <div className="flex flex-wrap gap-2 pt-1">
                          <Link
                            href="/dashboard/inventory/products"
                            className="font-bold text-[#00b4d8] underline"
                          >
                            Your inventory
                          </Link>
                          <Link
                            href="/dashboard/connections/pricing"
                            className="font-bold text-slate-600 underline"
                          >
                            Pricing agreements
                          </Link>
                        </div>
                      </div>
                    )}
                  {catalogueGroups.unfilteredTotal > 0 && (
                      <input
                        type="search"
                        className="input !p-2 !text-sm w-full mb-2 bg-white"
                        placeholder="Search catalogue (name, SKU, type)…"
                        value={catalogueSearch}
                        onChange={(e) => setCatalogueSearch(e.target.value)}
                      />
                    )}
                  {catalogueSearch &&
                    catalogueGroups.total === 0 &&
                    catalogueGroups.unfilteredTotal > 0 && (
                      <p className="text-[11px] text-slate-500 mb-2">
                        No products match “{catalogueSearch}”. Clear search or use
                        free text.
                      </p>
                    )}
                  {catalogueGroups.agreement.length > 0 && (
                    <>
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1.5">
                        Agreed list ({catalogueGroups.agreement.length})
                      </div>
                      <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto mb-2">
                        {catalogueGroups.agreement.map((l) => (
                          <button
                            key={l.key}
                            type="button"
                            onClick={() => addCatalogueLine(l)}
                            className="text-[11px] font-semibold px-2.5 py-1 rounded-full border border-emerald-300/50 bg-white text-slate-700 hover:bg-emerald-50"
                            title={
                              l.public_id
                                ? `Add line · passport /p/${l.public_id}`
                                : 'Add line at agreed list price'
                            }
                          >
                            {l.product_name}
                            {l.public_id ? (
                              <span className="text-emerald-700 ml-0.5" title="Has product passport">
                                ◆
                              </span>
                            ) : null}
                            <span className="text-neutral-400 font-normal ml-1">
                              @ {Number(l.unit_price).toFixed(2)}{' '}
                              {l.currency || poCurrency}
                            </span>
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  {catalogueGroups.inventoryByType.length > 0 && (
                    <>
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1.5">
                        Their inventory (
                        {catalogueGroups.inventoryByType.reduce(
                          (s, g) => s + g.items.length,
                          0
                        )}
                        )
                      </div>
                      <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                        {catalogueGroups.inventoryByType
                          .flatMap((g) => g.items)
                          .slice(0, 48)
                          .map((l) => (
                            <button
                              key={l.key}
                              type="button"
                              onClick={() => addCatalogueLine(l)}
                              className="text-[11px] font-semibold px-2.5 py-1 rounded-full border border-[#00b4d8]/30 bg-white text-slate-700 hover:bg-[#00b4d8]/10"
                              title={
                                l.public_id
                                  ? `${productTypeLabel(l.product_type)} · passport /p/${l.public_id}`
                                  : `${productTypeLabel(l.product_type)} · add from supplier inventory`
                              }
                            >
                              {l.product_name}
                              {l.public_id ? (
                                <span className="text-emerald-700 ml-0.5" title="Has product passport">
                                  ◆
                                </span>
                              ) : null}
                              {l.sku ? (
                                <span className="text-neutral-400 font-normal ml-1">
                                  {l.sku}
                                </span>
                              ) : null}
                            </button>
                          ))}
                      </div>
                    </>
                  )}
                  {catalogueGroups.buyerInventoryByType.length > 0 && (
                    <>
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1.5 mt-2">
                        Your inventory (
                        {catalogueGroups.buyerInventoryByType.reduce(
                          (s, g) => s + g.items.length,
                          0
                        )}
                        )
                      </div>
                      <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                        {catalogueGroups.buyerInventoryByType
                          .flatMap((g) => g.items)
                          .slice(0, 48)
                          .map((l) => (
                            <button
                              key={l.key}
                              type="button"
                              onClick={() => addCatalogueLine(l)}
                              className="text-[11px] font-semibold px-2.5 py-1 rounded-full border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                              title={`${productTypeLabel(l.product_type)} · add from your inventory`}
                            >
                              {l.product_name}
                              {l.sku ? (
                                <span className="text-neutral-400 font-normal ml-1">
                                  {l.sku}
                                </span>
                              ) : null}
                              <span className="text-neutral-400 font-normal ml-1">
                                @ {Number(l.unit_price).toFixed(2)}{' '}
                                {l.currency || poCurrency}
                              </span>
                            </button>
                          ))}
                      </div>
                    </>
                  )}
                  <p className="text-[10px] text-neutral-500 mt-2">
                    <Link
                      href="/dashboard/inventory/products"
                      className="text-[#00b4d8] underline"
                    >
                      Your inventory
                    </Link>
                    {' · '}
                    <Link
                      href="/dashboard/connections/pricing"
                      className="text-[#00b4d8] underline"
                    >
                      Pricing agreements
                    </Link>
                    {' · '}
                    <Link
                      href="/dashboard/connections"
                      className="text-[#00b4d8] underline"
                    >
                      Network
                    </Link>
                    {' · '}
                    <Link
                      href="/dashboard/customers/orders?tab=inbound"
                      className="text-slate-600 underline"
                    >
                      Your inbound POs (as seller)
                    </Link>
                  </p>
                </div>
              )}
            </div>

            <div className="grid sm:grid-cols-3 gap-3">
              <div>
                <label className="text-xs font-medium">Promised delivery date</label>
                <input
                  type="date"
                  className="input mt-1 w-full !p-3 !text-sm"
                  value={promisedDate}
                  onChange={(e) => setPromisedDate(e.target.value)}
                />
                <p className="text-[10px] text-neutral-500 mt-0.5">
                  Required for On-Time OTIFEF
                </p>
              </div>
              <div>
                <label className="text-xs font-medium">Payment terms</label>
                <select
                  className="input mt-1 w-full !p-3 !text-sm"
                  value={
                    paymentTermsOptions.includes(paymentTerms)
                      ? paymentTerms
                      : paymentTermsOptions[0] || 'Net 30'
                  }
                  onChange={(e) => setPaymentTerms(e.target.value)}
                >
                  {paymentTermsOptions.map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </select>
                <p className="text-[10px] text-neutral-500 mt-0.5">
                  Copied from the supplier book. The option list lives in{' '}
                  <Link
                    href="/dashboard/my-business/settings"
                    className="text-[#00b4d8] underline"
                  >
                    Company settings
                  </Link>
                  .
                </p>
              </div>
              <div>
                <label className="text-xs font-medium">PO currency *</label>
                <select
                  className="input mt-1 w-full !p-3 !text-sm font-semibold"
                  value={poCurrency}
                  onChange={(e) => setPoCurrency(e.target.value)}
                >
                  {COMMON_CURRENCIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <FxRateStrip currency={poCurrency} />

            <div>
              <label className="text-xs font-medium">Description / notes</label>
              <textarea
                className="input mt-1 w-full !p-3 !text-sm min-h-[70px]"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Delivery instructions, reference numbers…"
              />
            </div>

            {advancedOpen && (
            <>
            <div>
              <label className="text-xs font-medium">
                Related sales invoice (optional)
              </label>
              <input
                className="input mt-1 w-full !p-3 !text-sm"
                value={relatedInvoiceNumber}
                onChange={(e) => setRelatedInvoiceNumber(e.target.value)}
                placeholder="INV-20260828-Q4HD-R2"
              />
              <p className="text-[11px] text-neutral-500 mt-1">
                If you already invoiced a customer for these goods, accepting
                this PO posts inventory at PO cost and that amount becomes
                cost of sales.
              </p>
            </div>

            {/* Cost allocation — collapsed at start of PO process */}
            <div className="rounded-2xl border border-violet-100 bg-violet-50/40 overflow-hidden">
              <button
                type="button"
                onClick={() => setCostAllocOpen((v) => !v)}
                className="w-full flex flex-wrap items-center justify-between gap-2 p-4 text-left hover:bg-violet-50/80 transition-colors"
                aria-expanded={costAllocOpen}
              >
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-violet-950 flex items-center gap-2">
                    Cost allocation
                    <span className="text-[10px] font-semibold uppercase tracking-wide text-violet-700/70 normal-case">
                      {costAllocOpen ? '· open' : '· optional · expand later'}
                    </span>
                  </h3>
                  <p className="text-[11px] text-violet-900/70 mt-0.5 leading-relaxed">
                    {costBuId || costWcId || costWsId || costAssetId
                      ? 'Dimensions selected — expand to edit.'
                      : 'Optional: charge this PO to a BU, cell, station, or asset after lines are set.'}
                  </p>
                </div>
                <span className="text-xs font-bold text-violet-800 shrink-0 px-2.5 py-1 rounded-full border border-violet-200 bg-white">
                  {costAllocOpen ? 'Collapse' : 'Expand'}
                </span>
              </button>
              {costAllocOpen && (
              <div className="px-4 pb-4 space-y-3 border-t border-violet-100/80">
              <div className="flex flex-wrap items-start justify-between gap-2 pt-3">
                <p className="text-[11px] text-violet-900/70 leading-relaxed max-w-md">
                  On complete / receive, cost entries and GL journals post with these
                  dimensions.
                </p>
                <Link
                  href="/dashboard/manufacturing/cost-centres"
                  className="text-[11px] font-semibold text-violet-700 underline shrink-0"
                >
                  Cost centres
                </Link>
              </div>
              {costStructureLoaded &&
                !costBus.length &&
                !costWcs.length &&
                !costWss.length &&
                !costAssets.length && (
                  <p className="text-[11px] text-amber-900 bg-amber-50 border border-amber-100 rounded-xl px-3 py-2">
                    No cost objects yet.{' '}
                    <Link
                      href="/dashboard/manufacturing/cost-centres"
                      className="font-bold underline"
                    >
                      Create business units, cells, or assets
                    </Link>{' '}
                    so every PO can be allocated correctly.
                  </p>
                )}
              <div className="grid sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-[11px] font-medium text-violet-950">
                    Business unit / plant
                  </label>
                  <select
                    className="input mt-1 w-full !p-2.5 !text-sm bg-white"
                    value={costBuId ?? ''}
                    onChange={(e) =>
                      setCostBuId(e.target.value ? Number(e.target.value) : null)
                    }
                  >
                    <option value="">— None —</option>
                    {costBus.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.code ? `${o.code} · ` : ''}
                        {o.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-[11px] font-medium text-violet-950">
                    Work centre / cell
                  </label>
                  <select
                    className="input mt-1 w-full !p-2.5 !text-sm bg-white"
                    value={costWcId ?? ''}
                    onChange={(e) =>
                      setCostWcId(e.target.value ? Number(e.target.value) : null)
                    }
                  >
                    <option value="">— None —</option>
                    {costWcs.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.code ? `${o.code} · ` : ''}
                        {o.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-[11px] font-medium text-violet-950">
                    Work station
                  </label>
                  <select
                    className="input mt-1 w-full !p-2.5 !text-sm bg-white"
                    value={costWsId ?? ''}
                    onChange={(e) =>
                      setCostWsId(e.target.value ? Number(e.target.value) : null)
                    }
                  >
                    <option value="">— None —</option>
                    {costWss.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.code ? `${o.code} · ` : ''}
                        {o.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-[11px] font-medium text-violet-950">
                    Asset (machine / tool)
                  </label>
                  <select
                    className="input mt-1 w-full !p-2.5 !text-sm bg-white"
                    value={costAssetId ?? ''}
                    onChange={(e) =>
                      setCostAssetId(
                        e.target.value ? Number(e.target.value) : null
                      )
                    }
                  >
                    <option value="">— None —</option>
                    {costAssets.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.code ? `${o.code} · ` : ''}
                        {o.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-2">
                  <label className="text-[11px] font-medium text-violet-950">
                    Cost category (GL mapping)
                  </label>
                  <select
                    className="input mt-1 w-full !p-2.5 !text-sm bg-white max-w-xs"
                    value={costCategory}
                    onChange={(e) => setCostCategory(e.target.value)}
                  >
                    {COST_CATEGORIES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              {(costBuId || costWcId || costWsId || costAssetId) && (
                <p className="text-[10px] text-violet-800 font-medium">
                  Allocation will post on complete, receive-to-stock, or paid —
                  Dr expense · Cr AP, rolled into cost centres.
                </p>
              )}
              </div>
              )}
            </div>
            </>
            )}

            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <div>
                  <label className="text-xs font-medium">Line items *</label>
                  <p className="text-[10px] text-neutral-500 mt-0.5">
                    {selectedSrmId
                      ? catalogueLoading
                        ? 'Loading catalogue…'
                        : supplierCatalogue.length
                          ? catalogueGroups.supplierTotal === 0 &&
                            catalogueGroups.buyerTotal > 0
                            ? `Pick from your inventory (${catalogueGroups.buyerTotal}) or free text. ${selectedSupplier?.trading_name || 'Supplier'} has not published a catalogue yet.`
                            : `Pick from catalogue (${supplierCatalogue.length}) or free text.`
                          : 'No catalogue yet — add SKUs under Inventory or use free-text lines.'
                      : 'Select a supplier first to load the catalogue.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setLineItems([
                      ...lineItems,
                      {
                        product_id: null,
                        item_name: '',
                        quantity: 1,
                        unit_price: 0,
                        uom: 'ea',
                      },
                    ]);
                    setLineCatalogueKeys((k) => [...k, null]);
                  }}
                  className="text-xs font-semibold text-[#00b4d8]"
                >
                  + Add line
                </button>
              </div>
              <div className="space-y-2">
                {lineItems.map((item, idx) => {
                  const catKey = lineCatalogueKeys[idx] || null;
                  const linked =
                    catKey
                      ? supplierCatalogue.find((c) => c.key === catKey)
                      : item.product_id
                        ? supplierCatalogue.find(
                            (c) =>
                              c.seller_product_id != null &&
                              Number(c.seller_product_id) ===
                                Number(item.product_id)
                          )
                        : null;
                  const selectValue = linked?.key || 'custom';
                  const showNameInput = !linked;
                  return (
                    <div
                      key={idx}
                      className="grid grid-cols-12 gap-2 items-start border rounded-2xl p-2.5 bg-neutral-50/50"
                    >
                      <div className="col-span-12 sm:col-span-5 space-y-1.5">
                        <select
                          className="input !p-2 !text-sm w-full font-medium"
                          value={selectValue}
                          disabled={!selectedSrmId}
                          onChange={(e) => {
                            const v = e.target.value;
                            if (v === 'custom') {
                              applyCatalogueItem(idx, null);
                            } else {
                              applyCatalogueItem(idx, v);
                            }
                          }}
                          aria-label={`Line ${idx + 1} supplier product`}
                        >
                          <option value="custom">
                            Custom / free text…
                          </option>
                          {catalogueGroups.agreement.length > 0 && (
                            <optgroup label="Agreed list prices">
                              {catalogueGroups.agreement.map((p) => (
                                <option key={p.key} value={p.key}>
                                  {p.product_name}
                                  {p.sku ? ` (${p.sku})` : ''}
                                  {p.unit_price > 0
                                    ? ` · ${p.currency} ${Number(p.unit_price).toFixed(2)}`
                                    : ''}
                                </option>
                              ))}
                            </optgroup>
                          )}
                          {catalogueGroups.inventoryByType.map(
                            ({ type, items }) => (
                              <optgroup
                                key={`sup-${type}`}
                                label={`Supplier · ${productTypeLabel(type)}`}
                              >
                                {items.map((p) => (
                                  <option key={p.key} value={p.key}>
                                    {p.product_name}
                                    {p.sku ? ` (${p.sku})` : ''}
                                    {p.unit_price > 0
                                      ? ` · ${p.currency} ${Number(p.unit_price).toFixed(2)}`
                                      : ''}
                                  </option>
                                ))}
                              </optgroup>
                            )
                          )}
                          {catalogueGroups.buyerInventoryByType.map(
                            ({ type, items }) => (
                              <optgroup
                                key={`mine-${type}`}
                                label={`My inventory · ${productTypeLabel(type)}`}
                              >
                                {items.map((p) => (
                                  <option key={p.key} value={p.key}>
                                    {p.product_name}
                                    {p.sku ? ` (${p.sku})` : ''}
                                    {p.unit_price > 0
                                      ? ` · ${p.currency} ${Number(p.unit_price).toFixed(2)}`
                                      : ''}
                                  </option>
                                ))}
                              </optgroup>
                            )
                          )}
                        </select>
                        {showNameInput ? (
                          <input
                            className="input !p-2 !text-sm w-full"
                            placeholder="Item description (free text)"
                            value={item.item_name}
                            onChange={(e) => {
                              const u = [...lineItems];
                              u[idx] = {
                                ...u[idx],
                                product_id: null,
                                item_name: e.target.value,
                              };
                              setLineItems(u);
                              setLineCatalogueKeys((keys) => {
                                const k = [...keys];
                                while (k.length <= idx) k.push(null);
                                k[idx] = null;
                                return k;
                              });
                            }}
                          />
                        ) : (
                          <p className="text-[10px] text-neutral-500 px-0.5 leading-relaxed">
                            <span className="font-semibold text-slate-700">
                              {item.item_name}
                            </span>
                            {' · '}
                            {linked?.source === 'agreement'
                              ? 'Agreed list'
                              : linked?.source === 'buyer_inventory'
                                ? 'Your inventory'
                                : productTypeLabel(linked?.product_type)}
                            {linked?.sku ? ` · SKU ${linked.sku}` : ''}
                            {linked?.agreement_title
                              ? ` · ${linked.agreement_title}`
                              : ''}
                            {linked?.onchain_status ? (
                              <span className="ml-1 capitalize text-emerald-700 font-semibold">
                                · passport {linked.onchain_status}
                              </span>
                            ) : null}
                            {' · '}
                            {linked?.public_id ? (
                              <>
                                <a
                                  href={`/p/${linked.public_id}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-emerald-700 font-semibold underline-offset-2 hover:underline"
                                  title="Open public product passport (hash / on-chain proof)"
                                >
                                  Passport
                                </a>
                                {' · '}
                              </>
                            ) : null}
                            <button
                              type="button"
                              className="text-[#00b4d8] font-semibold underline-offset-2 hover:underline"
                              onClick={() => {
                                const u = [...lineItems];
                                u[idx] = {
                                  ...u[idx],
                                  product_id: null,
                                };
                                setLineItems(u);
                                setLineCatalogueKeys((keys) => {
                                  const k = [...keys];
                                  while (k.length <= idx) k.push(null);
                                  k[idx] = null;
                                  return k;
                                });
                              }}
                            >
                              Edit as free text
                            </button>
                          </p>
                        )}
                      </div>
                      <input
                        type="number"
                        min={0}
                        className="input !p-2 !text-sm col-span-4 sm:col-span-2"
                        placeholder="Qty"
                        value={item.quantity}
                        onChange={(e) => {
                          const u = [...lineItems];
                          u[idx] = {
                            ...u[idx],
                            quantity: Number(e.target.value),
                          };
                          setLineItems(u);
                        }}
                      />
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        className="input !p-2 !text-sm col-span-4 sm:col-span-2"
                        placeholder="Price"
                        value={item.unit_price}
                        onChange={(e) => {
                          const u = [...lineItems];
                          u[idx] = {
                            ...u[idx],
                            unit_price: Number(e.target.value),
                          };
                          setLineItems(u);
                        }}
                      />
                      <input
                        className="input !p-2 !text-sm col-span-3 sm:col-span-2"
                        placeholder="UoM"
                        value={item.uom || ''}
                        onChange={(e) => {
                          const u = [...lineItems];
                          u[idx] = { ...u[idx], uom: e.target.value };
                          setLineItems(u);
                        }}
                      />
                      <button
                        type="button"
                        className="col-span-1 p-2 text-red-500"
                        onClick={() => {
                          if (lineItems.length <= 1) return;
                          setLineItems(lineItems.filter((_, i) => i !== idx));
                          setLineCatalogueKeys((keys) =>
                            keys.filter((_, i) => i !== idx)
                          );
                        }}
                        aria-label="Remove line"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                      {poVatRate > 0 && (
                        <div className="col-span-12 flex flex-wrap items-center gap-2 text-xs text-neutral-600">
                          <label htmlFor={'po-vat-' + idx}>VAT treatment</label>
                          <select
                            id={'po-vat-' + idx}
                            className="input !p-1.5 !text-xs w-auto"
                            value={normalizeVatTreatment(item.vat_treatment)}
                            onChange={(e) => {
                              const u = [...lineItems];
                              u[idx] = { ...u[idx], vat_treatment: normalizeVatTreatment(e.target.value) };
                              setLineItems(u);
                            }}
                          >
                            {VAT_TREATMENTS.map((t) => (
                              <option key={t} value={t}>
                                {VAT_TREATMENT_LABEL[t]}
                              </option>
                            ))}
                          </select>
                          <span className="tabular-nums">
                            VAT {(poVat.items.find((_, k) => k === idx)?.vat_amount ?? 0).toFixed(2)} · incl. {(poVat.items.find((_, k) => k === idx)?.line_total_incl_vat ?? 0).toFixed(2)}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {advancedOpen && (
            <>
            {/* Settlement: standard vs escrow (not for hub commitments) */}
            {orderKind === 'hub' ? (
              <div className="rounded-2xl border border-indigo-100 bg-indigo-50/50 px-4 py-3 text-xs text-indigo-950 leading-relaxed">
                <strong>Hub order</strong> is an off-chain volume commitment. Settlement and escrow
                apply on each <strong>call-off</strong> shipment, not on the hub itself.
              </div>
            ) : (
            <div className="rounded-2xl border border-neutral-200 bg-white p-4 space-y-3">
              <div className="text-xs font-bold uppercase tracking-wider text-neutral-400">
                Settlement type
              </div>
              <div className="grid sm:grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setUseEscrow(false)}
                  className={`text-left rounded-2xl border px-4 py-3 transition-all ${
                    !useEscrow
                      ? 'border-emerald-500 bg-emerald-50 shadow-sm ring-1 ring-emerald-200'
                      : 'border-neutral-200 bg-white hover:border-emerald-300'
                  }`}
                >
                  <div className="flex items-center gap-2 font-semibold text-sm text-slate-900">
                    <FileText className="w-4 h-4 text-emerald-600" />
                    Standard PO
                  </div>
                  <p className="text-[11px] text-neutral-500 mt-1 leading-relaxed">
                    Off-chain only. Send, accept, record delivery (OTIFEF), rate supplier. No wallet
                    required.
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (escrowEnabled) setUseEscrow(true);
                    else
                      toast.error(
                        'Escrow disabled. Set NEXT_PUBLIC_SUPPLIER_PO_ESCROW_ENABLED=true (default is on).'
                      );
                  }}
                  disabled={!escrowEnabled}
                  className={`text-left rounded-2xl border px-4 py-3 transition-all ${
                    useEscrow && escrowEnabled
                      ? 'border-[#00b4d8] bg-[#00b4d8]/10 shadow-sm ring-1 ring-[#00b4d8]/30'
                      : 'border-neutral-200 bg-white hover:border-[#00b4d8]/40'
                  } ${!escrowEnabled ? 'opacity-50 cursor-not-allowed' : ''}`}
                >
                  <div className="flex items-center gap-2 font-semibold text-sm text-slate-900">
                    <Shield className="w-4 h-4 text-[#00b4d8]" />
                    Escrow PO
                  </div>
                  <p className="text-[11px] text-neutral-500 mt-1 leading-relaxed">
                    On-chain funds locked until delivery. Connect wallet, set supplier 0x address,
                    then create → fund → ship → confirm.
                  </p>
                </button>
              </div>

              {useEscrow && escrowEnabled && (
                <div className="space-y-3 pt-1 border-t border-neutral-100">
                  <div className="flex flex-wrap gap-2">
                    {usdcEnabled && (
                      <button
                        type="button"
                        onClick={() => setEscrowAsset('usdc')}
                        className={`text-xs font-semibold px-3 py-1.5 rounded-full border ${
                          escrowAsset === 'usdc'
                            ? 'bg-violet-600 text-white border-violet-600'
                            : 'bg-white border-neutral-200'
                        }`}
                      >
                        USDC (Base) · recommended
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setEscrowAsset('eth')}
                      className={`text-xs font-semibold px-3 py-1.5 rounded-full border ${
                        escrowAsset === 'eth'
                          ? 'bg-[#00b4d8] text-white border-[#00b4d8]'
                          : 'bg-white border-neutral-200'
                      }`}
                    >
                      ETH (Sepolia · dev)
                    </button>
                  </div>
                  {!usdcEnabled && (
                    <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-100 rounded-lg px-2 py-1.5">
                      ETH Sepolia escrow is available. Deploy USDC escrow and set{' '}
                      <code>NEXT_PUBLIC_USDC_ESCROW_ADDRESS</code> for the recommended stablecoin path.
                    </p>
                  )}
                  <p className="text-xs text-neutral-600">
                    SupplierAdvisor® pays the supplier&apos;s stored wallet. The address is loaded
                    only when you sign the escrow.
                    {selectedSupplier?.wallet_ready
                      ? ' This supplier has a payout wallet ready.'
                      : ' This supplier has not set a payout wallet yet.'}
                  </p>
                  {escrowAsset === 'usdc' && usdcEnabled ? (
                    <button
                      type="button"
                      className="text-xs font-semibold text-[#00b4d8] hover:underline"
                      onClick={() => {
                        if (!companyId || !selectedSupplier?.linked_profile_id) {
                          toast.error('Link this supplier on SupplierAdvisor® before escrow');
                          return;
                        }
                        void fetchOnchainPayeeWallet({
                          companyId,
                          supplierProfileId: selectedSupplier.linked_profile_id,
                          privyUserId,
                        })
                          .then((address) => setSupplierWallet(address))
                          .catch((e: unknown) =>
                            toast.error(e instanceof Error ? e.message : 'No payout wallet')
                          );
                      }}
                    >
                      Load payout wallet to sign USDC escrow
                    </button>
                  ) : null}
                  {escrowAsset === 'eth' && (
                    <div>
                      <label className="text-xs font-medium">
                        Escrow amount (ETH) — optional override
                      </label>
                      <input
                        className="input mt-1 w-full !p-3 !text-sm font-mono"
                        placeholder={`Auto ≈ ${fiatToEthString(totalAmount, ETH_RATE_ZAR)} from PO total`}
                        value={escrowEthOverride}
                        onChange={(e) => setEscrowEthOverride(e.target.value)}
                      />
                      <p className="text-[11px] text-amber-800 mt-1 bg-amber-50 border border-amber-100 rounded-lg px-2 py-1">
                        Dev path: empty uses fiat÷{ETH_RATE_ZAR.toLocaleString()} rate.
                      </p>
                    </div>
                  )}
                  {connectedWallet ? (
                    <p className="text-[11px] text-emerald-700">
                      Buyer wallet connected: {connectedWallet.slice(0, 6)}…
                      {connectedWallet.slice(-4)}
                    </p>
                  ) : (
                    <p className="text-[11px] text-amber-700 font-medium">
                      Connect wallet above before sending an escrow PO.
                    </p>
                  )}
                  {escrowAsset === 'usdc' && usdcEnabled && supplierWallet && (
                    <UsdcEscrowActions
                      supplierWallet={supplierWallet}
                      fiatAmount={totalAmount}
                      metadataURI={`https://supplieradvisor.com/po/draft`}
                      onCreated={({ onchainPoId, txHash }) => {
                        toast.success(
                          `USDC createPO #${onchainPoId} — raise PO then link tx ${txHash.slice(0, 10)}…`
                        );
                      }}
                    />
                  )}
                </div>
              )}
            </div>
            )}
            </>
            )}

            <div className="flex flex-col sm:flex-row flex-wrap gap-2 pt-2 border-t">
              {/* Primary actions depend on order kind */}
              {orderKind === 'hub' ? (
                <button
                  type="button"
                  disabled={saving || isContractPending}
                  onClick={() => {
                    setUseEscrow(false);
                    void handleRaisePO(false, { mode: 'standard' });
                  }}
                  className="btn-primary !py-3 !px-6 text-sm inline-flex items-center gap-2"
                >
                  {saving ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <>
                      <Package className="w-4 h-4" /> Create hub order
                    </>
                  )}
                </button>
              ) : (
                <>
              <button
                type="button"
                disabled={saving || isContractPending}
                onClick={() => {
                  setUseEscrow(false);
                  void handleRaisePO(true, { mode: 'standard', email: true });
                }}
                className={`${
                  !useEscrow ? 'btn-primary' : 'btn-secondary'
                } !py-3 !px-6 text-sm min-h-[44px] inline-flex items-center gap-2`}
              >
                {saving && !useEscrow ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <>
                    <Mail className="w-4 h-4" />
                    {orderKind === 'call_off' ? 'Save & email call-off' : 'Save & email'}
                  </>
                )}
              </button>
              {escrowEnabled && advancedOpen && (
                <button
                  type="button"
                  disabled={saving || isContractPending}
                  onClick={() => {
                    setUseEscrow(true);
                    void handleRaisePO(false, { mode: 'escrow' });
                  }}
                  className={`${
                    useEscrow ? 'btn-primary' : 'btn-secondary'
                  } !py-3 !px-6 text-sm min-h-[44px] inline-flex items-center gap-2`}
                >
                  {saving && useEscrow ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <>
                      <Shield className="w-4 h-4" /> Send escrow
                      {orderKind === 'call_off' ? ' call-off' : ' PO'}
                    </>
                  )}
                </button>
              )}
                </>
              )}
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleRaisePO(true, { mode: 'standard' })}
                className="btn-secondary !py-3 !px-5 text-sm min-h-[44px]"
              >
                Save draft
              </button>
            </div>
          </div>

          <div className="lg:col-span-2 space-y-4">
            <div className="bg-white border border-[#00b4d8]/25 rounded-3xl p-6 bg-gradient-to-br from-white to-[#00b4d8]/[0.06]">
              <div className="text-xs text-neutral-400 uppercase tracking-wide font-semibold">
                Order total (incl. VAT)
              </div>
              <div className="text-4xl font-black tracking-tighter mt-1 text-slate-800">
                {poCurrency}{' '}
                {totalAmount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </div>
              <dl className="mt-2 text-xs text-neutral-600 space-y-0.5" data-testid="po-vat-summary">
                <div className="flex justify-between">
                  <dt>Subtotal (ex VAT)</dt>
                  <dd className="tabular-nums">{poVat.subtotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</dd>
                </div>
                <div className="flex justify-between">
                  <dt>{poVatRate > 0 ? 'VAT @@{Math.round(poVatRate * 100)}%' : 'VAT (none charged)'}</dt>
                  <dd className="tabular-nums">{poVat.vat.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</dd>
                </div>
              </dl>
              {selectedSupplier && !useEscrow && (
                <label className="mt-2 flex items-center gap-2 text-xs text-neutral-600">
                  <input
                    type="checkbox"
                    checked={poVatRate > 0}
                    disabled={!supplierDefaultVatRate}
                    onChange={(e) => setVatRateChoice(e.target.checked ? SA_VAT_RATE : 0)}
                  />
                  Charge VAT at 15%
                  {!supplierDefaultVatRate ? ' (supplier has no VAT number on file)' : ''}
                </label>
              )}
              {useEscrow && (
                <div className="text-sm text-[#0077b6] mt-2 font-medium">
                  {escrowAsset === 'usdc'
                    ? 'USDC escrow on Base (recommended)'
                    : `≈ ${amountInEth(totalAmount)} ETH escrow (dev)`}
                </div>
              )}
              <div className="mt-4 text-xs text-neutral-500 space-y-1.5">
                <div className="flex items-center gap-2">
                  <CheckCircle className="w-3.5 h-3.5 text-emerald-500" /> Off-chain audit trail
                </div>
                <div className="flex items-center gap-2">
                  <Clock className="w-3.5 h-3.5 text-[#00b4d8]" /> OTIFEF on delivery
                </div>
                <div className="flex items-center gap-2">
                  <Star className="w-3.5 h-3.5 text-amber-500" /> Rate after complete
                </div>
              </div>
            </div>
            <div className="bg-white border rounded-3xl p-5 text-sm text-neutral-600">
              <h3 className="font-bold text-slate-900 mb-2">Lifecycle</h3>
              <ol className="list-decimal list-inside space-y-1.5 text-xs">
                <li>Save draft or email the PO PDF</li>
                <li>Mark accepted — books (1140 / AP)</li>
                <li>Receive into stock — warehouse qty</li>
                <li>Create supplier invoice (buyer AP)</li>
                <li>Optional: escrow and hub orders under Advanced</li>
                <li>
                  <Link href="/dashboard/suppliers/ratings" className="text-[#00b4d8] underline">
                    Rate supplier
                  </Link>
                </li>
              </ol>
            </div>
          </div>
        </div>
      )}

      {tab === 'pipeline' && (
        <>
          <SrmToolbar
            meta={
              loading
                ? 'Loading purchase orders…'
                : `${pipelineRows.length} purchase order${pipelineRows.length === 1 ? '' : 's'}`
            }
          >
            <SrmSearch
              value={pipelineQuery}
              onChange={setPipelineQuery}
              label="Search purchase orders"
              placeholder="Search supplier, status, or PO number"
            />
            <div className="flex flex-wrap gap-2">
              {(
                [
                  ['all', 'All'],
                  ['open', 'Open'],
                  ['completed', 'Completed'],
                  ['onchain', 'On-chain'],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setFilter(k)}
                  className={`${srmFocus} rounded-full border px-3 py-1.5 text-xs font-semibold ${
                    filter === k
                      ? 'border-[#00b4d8] bg-[#00b4d8] text-slate-950'
                      : 'border-neutral-200 bg-white text-slate-700'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <SrmViewSwitch
              value={pipelineView === 'table' ? 'list' : pipelineView}
              onChange={setPipelineView}
              views={['list', 'board']}
              label="Purchase order layout"
            />
          </SrmToolbar>

          {pipelineView === 'board' && !loading && pipelineRows.length > 0 ? (
            <div className="mb-4">
              <SrmBoard
                columns={[
                  ...PO_BOARD_COLUMNS.map((id) => ({ id, label: id })),
                  { id: 'other', label: 'Other' },
                ]}
                items={pipelineRows}
                columnOf={(po) => poBoardColumn(po.status)}
                renderItem={(po) => (
                  <article key={po.id} className="rounded-2xl border border-slate-200 bg-white p-3">
                    <button
                      type="button"
                      className={`${srmFocus} w-full text-left`}
                      onClick={() => {
                        setPipelineQuery(String(po.id));
                        setPipelineView('list');
                      }}
                    >
                      <div className="font-bold text-slate-900">{po.po_number || `PO #${po.id}`}</div>
                      <div className="mt-1 truncate text-xs text-slate-600">
                        {po.supplier_name || `Supplier #${po.supplier_id || ''}`}
                      </div>
                      <div className="mt-2 text-sm font-black tabular-nums text-slate-900">
                        {formatMoneyDisplay(Number(po.total_amount || 0), po.currency || 'ZAR', {
                          compact: false,
                        })}
                        {Number(po.tax_amount || 0) > 0 && (
                          <span className="ml-1 text-[10px] font-semibold text-slate-500">incl. VAT</span>
                        )}
                      </div>
                    </button>
                  </article>
                )}
              />
            </div>
          ) : null}

          <div className="bg-white border rounded-3xl overflow-hidden">
            {loading ? (
              <SrmSkeleton rows={4} />
            ) : pipelineRows.length === 0 ? (
              <div className="p-4">
                <SrmEmpty
                  title="No purchase orders in this view"
                  description="Raise a standard purchase order, or clear the search and status filter."
                  actionLabel="Raise a purchase order"
                  onAction={() => setTab('create')}
                />
              </div>
            ) : pipelineView === 'board' ? (
              <p className="px-5 py-4 text-xs text-slate-600">
                Open a card to jump to that purchase order in the list, where email, receive, and pay stay.
              </p>
            ) : (
              <ul className="divide-y">
                {pipelineRows.map((po) => {
                  const onchain = po.onchain_po_id != null && po.onchain_po_id !== '';
                  const busy = busyId === po.id;
                  return (
                    <li key={po.id} className="px-4 sm:px-6 py-5">
                      <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2 mb-1">
                            <span className="font-bold text-slate-900">{po.po_number || `PO #${po.id}`}</span>
                            <span
                              className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full ${poStatusBadgeClass(po.status)}`}
                            >
                              {po.status}
                            </span>
                            {inventoryReceived(po) && (
                              <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full border bg-emerald-100 text-emerald-900 border-emerald-200">
                                Received
                              </span>
                            )}
                            {String(po.order_kind || '').toLowerCase() === 'hub' && (
                              <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full border bg-indigo-100 text-indigo-900 border-indigo-200">
                                Hub
                                {po.remaining_quantity != null
                                  ? ` · rem ${Number(po.remaining_quantity).toLocaleString()}`
                                  : ''}
                              </span>
                            )}
                            {String(po.order_kind || '').toLowerCase() === 'call_off' && (
                              <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full border bg-teal-100 text-teal-900 border-teal-200">
                                Call-off
                                {po.parent_po_id ? ` #${po.parent_po_id}` : ''}
                              </span>
                            )}
                            <SettleModeChip po={po} />
                            {onchain && (
                              <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-[#00b4d8]/15 text-[#0077b6]">
                                Escrow #{po.onchain_po_id}
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-neutral-500 mt-1">
                            Books on accept · warehouse on receive
                          </p>
                          <PoSupplierChain
                            status={String(po.status)}
                            productionStatus={po.production_status}
                            fulfilmentStatus={
                              po.metadata && typeof po.metadata === 'object'
                                ? String(
                                    (po.metadata as { fulfilment_status?: string })
                                      .fulfilment_status || ''
                                  ) || null
                                : null
                            }
                            shippedDate={
                              po.metadata && typeof po.metadata === 'object'
                                ? String(
                                    (po.metadata as { shipped_at?: string }).shipped_at ||
                                      ''
                                  ).slice(0, 10) || null
                                : null
                            }
                            inventoryReceived={inventoryReceived(po)}
                            lots={poDisplayLots(po)}
                          />
                          <PoPortalThread poId={po.id} withAuth={withAuth} />
                          <div className="text-sm text-neutral-600">
                            {po.supplier_name || `Supplier #${po.supplier_profile_id || po.supplier_id}`}
                            {' · '}
                            <span className="font-semibold text-slate-900">
                              {formatMoneyDisplay(Number(po.total_amount || 0), po.currency || 'ZAR', {
                                compact: false,
                              })}
                            </span>
                            {Number(po.tax_amount || 0) > 0 && (
                              <span className="text-xs text-neutral-500">
                                {' '}incl. VAT{' '}
                                {formatMoneyDisplay(Number(po.tax_amount || 0), po.currency || 'ZAR', {
                                  compact: false,
                                })}
                              </span>
                            )}
                            {poDeliveryLabel(po)}
                            {String(po.order_kind || '').toLowerCase() === 'hub' &&
                            po.call_off_window_end
                              ? ` · call-off until ${po.call_off_window_end}`
                              : ''}
                          </div>
                          {String(po.order_kind || '').toLowerCase() === 'hub' &&
                            (po.remaining_quantity == null ||
                              Number(po.remaining_quantity) > 0) &&
                            String(po.status).toLowerCase() !== 'cancelled' && (
                              <button
                                type="button"
                                className="mt-2 text-[11px] font-bold text-indigo-700 underline"
                                onClick={() => {
                                  setOrderKind('call_off');
                                  setParentHubPoId(po.id);
                                  setTab('create');
                                  toast.message(`Call-off against hub #${po.id}`);
                                }}
                              >
                                Call off from this hub →
                              </button>
                            )}
                          {po.description && (
                            <p className="text-xs text-neutral-500 mt-1 line-clamp-2">
                              {po.description}
                            </p>
                          )}
                          {typeof po.metadata?.related_invoice_number === 'string' &&
                            po.metadata.related_invoice_number && (
                              <p className="text-[11px] text-amber-800 mt-1">
                                Linked sale {String(po.metadata.related_invoice_number)}
                                {po.metadata.inventory_journal_id
                                  ? ' · inventory posted'
                                  : ' · COGS posts when accepted'}
                              </p>
                            )}
                          {(onchain ||
                            (po.metadata as { use_escrow?: boolean } | null)
                              ?.use_escrow) && (
                            <EscrowStepper po={po} compact />
                          )}
                          {po.onchain_tx && (
                            <a
                              href={sepoliaTx(String(po.onchain_tx))}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-[11px] text-[#00b4d8] mt-1"
                            >
                              View create tx <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                          {po.actual_delivery_date && (
                            <div className="text-[11px] text-emerald-700 mt-1">
                              Delivered {po.actual_delivery_date}
                              {po.delivered_quantity != null
                                ? ` · qty ${po.delivered_quantity}/${po.order_quantity ?? '—'}`
                                : ''}
                              {po.damaged_quantity
                                ? ` · damaged ${po.damaged_quantity}`
                                : ''}
                              {inventoryReceived(po) ? (
                                <span className="ml-1 font-semibold">· stock received</span>
                              ) : (
                                <span className="ml-1 text-amber-700 font-semibold">
                                  · stock pending
                                </span>
                              )}
                            </div>
                          )}
                          {(() => {
                            const bits: string[] = [];
                            const bu = costBus.find(
                              (o) => o.id === Number(po.business_unit_id)
                            );
                            const wc = costWcs.find(
                              (o) => o.id === Number(po.work_center_id)
                            );
                            const ws = costWss.find(
                              (o) => o.id === Number(po.work_station_id)
                            );
                            const as = costAssets.find(
                              (o) => o.id === Number(po.asset_id)
                            );
                            if (bu) bits.push(`BU ${bu.code || bu.name}`);
                            if (wc) bits.push(`Cell ${wc.code || wc.name}`);
                            if (ws) bits.push(`Station ${ws.code || ws.name}`);
                            if (as) bits.push(`Asset ${as.code || as.name}`);
                            if (po.cost_category && bits.length) {
                              bits.push(String(po.cost_category));
                            }
                            if (!bits.length && !po.cost_allocated_at) return null;
                            return (
                              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
                                {bits.length > 0 && (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-violet-100 text-violet-900 px-2 py-0.5 font-semibold">
                                    Cost · {bits.join(' · ')}
                                  </span>
                                )}
                                {po.cost_allocated_at ? (
                                  <span className="inline-flex items-center rounded-full bg-emerald-100 text-emerald-800 px-2 py-0.5 font-semibold">
                                    Posted to GL
                                    {po.cost_journal_entry_id
                                      ? ` · JE #${po.cost_journal_entry_id}`
                                      : ''}
                                  </span>
                                ) : bits.length > 0 ? (
                                  <span className="inline-flex items-center rounded-full bg-amber-50 text-amber-900 border border-amber-100 px-2 py-0.5 font-medium">
                                    Awaits complete / allocate
                                  </span>
                                ) : null}
                              </div>
                            );
                          })()}
                          {(() => {
                            const step = buyerNextStep(po);
                            if (!step) return null;
                            const tone =
                              step.tone === 'amber'
                                ? 'border-amber-100 bg-amber-50/80 text-amber-950'
                                : step.tone === 'sky'
                                  ? 'border-sky-100 bg-sky-50/80 text-sky-950'
                                  : step.tone === 'emerald'
                                    ? 'border-emerald-100 bg-emerald-50/80 text-emerald-950'
                                    : 'border-slate-100 bg-slate-50 text-slate-800';
                            return (
                              <div
                                className={`mt-2 rounded-xl border px-3 py-2 text-[11px] leading-relaxed ${tone}`}
                              >
                                <span className="font-bold">{step.title}</span>
                                {' — '}
                                {step.body}
                              </div>
                            );
                          })()}
                        </div>

                        <div className="flex flex-col w-full sm:w-auto sm:flex-row sm:flex-wrap gap-2">
                          <WhatsAppShareButton
                            text={buildPoWhatsAppText(po)}
                            phone={resolvePoPhone(po)}
                            label="WhatsApp"
                            title="Share this PO on WhatsApp with your supplier"
                          />
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void emailPurchaseOrder(po)}
                            className={`${
                              po.status === 'draft' ? 'btn-primary' : 'btn-secondary'
                            } !py-3 !px-4 text-sm min-h-[44px] w-full sm:w-auto inline-flex items-center justify-center gap-1`}
                            title="Email this purchase order to the supplier. You will be copied."
                          >
                            <Mail className="w-3.5 h-3.5" />
                            Email PO
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void downloadPurchaseOrderPdf(po)}
                            className="btn-secondary !py-3 !px-4 text-sm min-h-[44px] w-full sm:w-auto inline-flex items-center justify-center gap-1"
                            title="Download the same A4 purchase order PDF that is emailed"
                          >
                            <FileText className="w-3.5 h-3.5" />
                            Download PDF
                          </button>
                          {!po.cost_allocated_at &&
                            (po.business_unit_id ||
                              po.work_center_id ||
                              po.work_station_id ||
                              po.asset_id ||
                              (Array.isArray(po.cost_allocations) &&
                                po.cost_allocations.length > 0)) && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={async () => {
                                  setBusyId(po.id);
                                  try {
                                    const res = await fetch(
                                      '/api/suppliers/purchase-orders',
                                      {
                                        method: 'PATCH',
                                        headers: {
                                          'Content-Type': 'application/json',
                                        },
                                        body: JSON.stringify({
                                          companyId,
                                          privyUserId,
                                          id: po.id,
                                          action: 'allocate_cost',
                                        }),
                                      }
                                    );
                                    const data = await res.json();
                                    if (!res.ok) {
                                      throw new Error(
                                        data.error || 'Allocate failed'
                                      );
                                    }
                                    const ca = data.costAllocation as {
                                      skipped?: boolean;
                                      warning?: string;
                                      entryNumbers?: string[];
                                      journalIds?: number[];
                                    } | null;
                                    if (ca?.skipped && ca?.warning) {
                                      toast.message(ca.warning);
                                    } else if (ca?.entryNumbers?.length) {
                                      toast.success(
                                        `Cost posted · ${ca.entryNumbers.join(', ')}`
                                      );
                                    } else {
                                      toast.success(
                                        'Cost allocated to cost centre / GL'
                                      );
                                    }
                                    await load();
                                  } catch (e: unknown) {
                                    toast.error(
                                      e instanceof Error
                                        ? e.message
                                        : 'Allocate failed'
                                    );
                                  } finally {
                                    setBusyId(null);
                                  }
                                }}
                                className="btn-secondary !py-1.5 !px-3 text-xs border-violet-200 text-violet-900"
                                title="Post manufacturing cost entry + journal with cost dimensions"
                              >
                                Allocate cost
                              </button>
                            )}
                          {po.status === 'sent' && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void patchPo(po.id, { status: 'accepted' })}
                              className="btn-primary !py-3 !px-4 text-sm min-h-[44px] w-full sm:w-auto"
                            >
                              Mark accepted
                            </button>
                          )}
                          {['accepted', 'funded', 'invoiced', 'paid', 'completed'].includes(
                            String(po.status)
                          ) &&
                            !po.metadata?.inventory_journal_id && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  void patchPo(po.id, { action: 'post_accept_books' })
                                }
                                className="btn-secondary !py-1.5 !px-3 text-xs"
                                title="Post inventory, supplier AP, and COGS at this PO amount"
                              >
                                Post inventory + COGS
                              </button>
                            )}
                          {escrowEnabled &&
                            !onchain &&
                            ['sent', 'accepted', 'draft'].includes(String(po.status)) && (
                              <button
                                type="button"
                                disabled={isContractPending || !po.supplier_wallet_ready}
                                onClick={() => {
                                  if (!companyId) return;
                                  if (!connectedWallet) {
                                    toast.error('Connect wallet');
                                    return;
                                  }
                                  void fetchOnchainPayeeWallet({
                                    companyId,
                                    poId: po.id,
                                    supplierProfileId: po.supplier_profile_id,
                                    privyUserId,
                                  })
                                    .then((address) =>
                                      submitCreateOnchain(
                                        po.id,
                                        address,
                                        Number(po.total_amount || 0)
                                      )
                                    )
                                    .catch((e: unknown) =>
                                      toast.error(
                                        e instanceof Error
                                          ? e.message
                                          : 'Set the supplier payout wallet first'
                                      )
                                    );
                                }}
                                className="btn-secondary !py-1.5 !px-3 text-xs"
                              >
                                <Shield className="w-3 h-3" /> Create escrow
                              </button>
                            )}
                          {escrowEnabled &&
                            onchain &&
                            po.status !== 'funded' &&
                            po.status !== 'completed' &&
                            po.status !== 'cancelled' && (
                              <button
                                type="button"
                                disabled={isContractPending}
                                onClick={() => submitFundOnchain(po)}
                                className="btn-primary !py-1.5 !px-3 text-xs"
                              >
                                <Wallet className="w-3 h-3" /> Fund escrow
                              </button>
                            )}
                          {['accepted', 'funded', 'sent', 'invoiced'].includes(
                            String(po.status)
                          ) && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => openDelivery(po)}
                              className="btn-primary !py-1.5 !px-3 text-xs inline-flex items-center gap-1"
                            >
                              <Package className="w-3 h-3" /> Receive + OTIFEF
                            </button>
                          )}
                          {['completed', 'paid', 'invoiced', 'accepted', 'funded', 'sent', 'partially_received'].includes(
                            String(po.status)
                          ) &&
                            !inventoryReceived(po) && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => receiveToStock(po)}
                                className="btn-primary !py-3 !px-4 text-sm min-h-[44px] w-full sm:w-auto inline-flex items-center justify-center gap-1"
                                title="Capture goods received (actual qty, lots) into warehouse stock"
                              >
                                <Package className="w-3 h-3" /> Receive into stock
                              </button>
                            )}
                          {onchain &&
                            po.onchain_po_id != null &&
                            !['completed', 'cancelled'].includes(
                              String(po.status).toLowerCase()
                            ) && (
                              <EscrowDisputeButton
                                onchainPoId={po.onchain_po_id}
                                mode={
                                  String(
                                    (po.metadata as { escrow_asset?: string } | null)
                                      ?.escrow_asset || ''
                                  ).toLowerCase() === 'usdc'
                                    ? 'usdc'
                                    : 'eth'
                                }
                                onDisputed={() => void load()}
                              />
                            )}
                          {['accepted', 'funded', 'invoiced', 'paid'].includes(
                            String(po.status)
                          ) &&
                            inventoryReceived(po) &&
                            !resolveInvoiceId(po) && (
                              <Link
                                href={`/dashboard/accounting/accounts-payable?fromPo=${po.id}`}
                                className="btn-primary !py-3 !px-4 text-sm min-h-[44px] w-full sm:w-auto inline-flex items-center justify-center gap-1"
                                title="Create a supplier invoice (buyer AP) for this purchase order"
                              >
                                <FileText className="w-3 h-3" /> Create supplier invoice
                              </Link>
                            )}
                          {String(po.status).toLowerCase() === 'invoiced' &&
                            po.invoice_shared === false && (
                              <span
                                className="text-[10px] font-bold uppercase px-2 py-1 rounded-full bg-amber-100 text-amber-900"
                                title="Supplier has not shared the commercial invoice yet"
                              >
                                Awaiting share
                              </span>
                            )}
                          {String(po.status).toLowerCase() === 'invoiced' &&
                            po.invoice_shared !== false && (
                              <>
                              <Link
                                href={
                                  resolveInvoiceId(po)
                                    ? `/dashboard/buyer/documents?invoiceId=${resolveInvoiceId(po)}`
                                    : '/dashboard/buyer/documents'
                                }
                                className="btn-primary !py-3 !px-4 text-sm min-h-[44px] w-full sm:w-auto inline-flex items-center justify-center gap-1"
                                title="Open the supplier invoice"
                              >
                                <FileText className="w-3 h-3" /> Open invoice
                              </Link>
                              <Link
                                href={`/dashboard/accounting/accounts-payable?fromPo=${po.id}`}
                                className="btn-secondary !py-3 !px-4 text-sm min-h-[44px] w-full sm:w-auto inline-flex items-center justify-center gap-1"
                                title="Record payment against the supplier bill"
                              >
                                Mark paid
                              </Link>
                              </>
                            )}
                          {po.metadata &&
                            typeof po.metadata === 'object' &&
                            (po.metadata as { fulfilment_status?: string })
                              .fulfilment_status === 'shipped' && (
                              <span className="text-[10px] font-bold uppercase px-2 py-1 rounded-full bg-sky-100 text-sky-800">
                                Supplier shipped
                              </span>
                            )}
                          {escrowEnabled && onchain && po.status === 'funded' && (
                            <button
                              type="button"
                              disabled={isContractPending}
                              onClick={() => submitShipOnchain(po)}
                              className="btn-secondary !py-1.5 !px-3 text-xs"
                              title="Must be signed by the supplier wallet registered on-chain"
                            >
                              <Truck className="w-3 h-3" /> Mark shipped
                            </button>
                          )}
                          {escrowEnabled &&
                            onchain &&
                            (po.status === 'funded' || po.status === 'completed') && (
                              <button
                                type="button"
                                disabled={isContractPending}
                                onClick={() => submitReleaseOnchain(po)}
                                className="btn-secondary !py-1.5 !px-3 text-xs"
                                title="Buyer confirmDelivery — pays supplier after markShipped"
                              >
                                Confirm & pay
                              </button>
                            )}
                          {['completed', 'paid', 'invoiced'].includes(
                            String(po.status).toLowerCase()
                          ) && (
                            <Link
                              href={
                                po.supplier_profile_id || po.supplier_id
                                  ? `/dashboard/suppliers/ratings?ratee=${po.supplier_profile_id || po.supplier_id}&fromPo=${po.id}`
                                  : '/dashboard/suppliers/ratings'
                              }
                              className="btn-primary !py-1.5 !px-3 text-xs inline-flex items-center gap-1"
                            >
                              <Star className="w-3 h-3" /> Rate supplier
                            </Link>
                          )}
                          {['draft', 'sent', 'accepted'].includes(String(po.status)) && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void patchPo(po.id, { status: 'cancelled' })}
                              className="text-xs text-red-600 px-2"
                            >
                              Cancel
                            </button>
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </>
      )}

      {/* Delivery / OTIFEF modal */}
      {deliveryPo && (
        <div className="fixed inset-0 z-[100] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white w-full max-w-md rounded-3xl shadow-2xl border p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-bold text-lg">Record delivery · PO #{deliveryPo.id}</h3>
              <button type="button" onClick={() => setDeliveryPo(null)} className="p-2 rounded-xl hover:bg-neutral-100">
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-xs text-neutral-500 mb-4">
              One-tap receive: delivered qty defaults to ordered lines. OTIFEF =
              On-Time · In-Full · Error-Free. Then rate the supplier.
            </p>
            {Array.isArray(deliveryPo.items) && deliveryPo.items.length > 0 && (
              <ul className="mb-3 text-[11px] text-slate-600 space-y-1 max-h-24 overflow-y-auto rounded-xl border border-slate-100 bg-slate-50/80 px-3 py-2">
                {deliveryPo.items.map((line, i) => (
                  <li key={i} className="flex justify-between gap-2">
                    <span className="truncate">
                      {line.item_name || 'Line'}
                    </span>
                    <span className="shrink-0 tabular-nums text-slate-500">
                      {line.quantity} {line.uom || 'ea'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div className="space-y-3">
              <div>
                <label className="text-xs font-medium">Promised date</label>
                <input
                  type="date"
                  className="input mt-1 w-full !p-3 !text-sm"
                  value={deliveryForm.promised_date}
                  onChange={(e) =>
                    setDeliveryForm({ ...deliveryForm, promised_date: e.target.value })
                  }
                />
              </div>
              <div>
                <label className="text-xs font-medium">Actual delivery date *</label>
                <input
                  type="date"
                  className="input mt-1 w-full !p-3 !text-sm"
                  value={deliveryForm.actual_delivery_date}
                  onChange={(e) =>
                    setDeliveryForm({ ...deliveryForm, actual_delivery_date: e.target.value })
                  }
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-medium">Delivered qty</label>
                  <input
                    type="number"
                    min={0}
                    className="input mt-1 w-full !p-3 !text-sm"
                    value={deliveryForm.delivered_quantity}
                    onChange={(e) =>
                      setDeliveryForm({
                        ...deliveryForm,
                        delivered_quantity: Number(e.target.value),
                      })
                    }
                  />
                  <button
                    type="button"
                    className="mt-1 text-[10px] font-bold text-[#00b4d8] hover:underline"
                    onClick={() => {
                      const orderQty =
                        Number(deliveryPo.order_quantity) ||
                        (deliveryPo.items || []).reduce(
                          (s, i) => s + Number(i.quantity || 0),
                          0
                        );
                      setDeliveryForm((f) => ({
                        ...f,
                        delivered_quantity: orderQty,
                        damaged_quantity: 0,
                      }));
                    }}
                  >
                    Fill = ordered (in-full)
                  </button>
                </div>
                <div>
                  <label className="text-xs font-medium">Damaged qty</label>
                  <input
                    type="number"
                    min={0}
                    className="input mt-1 w-full !p-3 !text-sm"
                    value={deliveryForm.damaged_quantity}
                    onChange={(e) =>
                      setDeliveryForm({
                        ...deliveryForm,
                        damaged_quantity: Number(e.target.value),
                      })
                    }
                  />
                </div>
              </div>
              {deliveryOtifPreview && (
                <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5">
                  <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500 mb-1.5">
                    OTIFEF preview (this receipt)
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    <span
                      className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${
                        deliveryOtifPreview.onTime == null
                          ? 'bg-slate-200 text-slate-600'
                          : deliveryOtifPreview.onTime
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-amber-100 text-amber-900'
                      }`}
                    >
                      {deliveryOtifPreview.onTime == null
                        ? 'On-time: set dates'
                        : deliveryOtifPreview.onTime
                          ? 'On-time ✓'
                          : 'Late'}
                    </span>
                    <span
                      className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${
                        deliveryOtifPreview.inFull
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-amber-100 text-amber-900'
                      }`}
                    >
                      {deliveryOtifPreview.inFull
                        ? 'In-full ✓'
                        : `Short (${deliveryOtifPreview.delivered}/${deliveryOtifPreview.orderQty || '—'})`}
                    </span>
                    <span
                      className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${
                        deliveryOtifPreview.errorFree == null
                          ? 'bg-slate-200 text-slate-600'
                          : deliveryOtifPreview.errorFree
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-red-100 text-red-800'
                      }`}
                    >
                      {deliveryOtifPreview.errorFree == null
                        ? 'Error-free: —'
                        : deliveryOtifPreview.errorFree
                          ? 'Error-free ✓'
                          : `Damaged ${deliveryOtifPreview.damaged}`}
                    </span>
                  </div>
                </div>
              )}
            </div>
            <div className="flex flex-col gap-2 mt-6">
              <button
                type="button"
                onClick={() => void submitDelivery({ rateAfter: true })}
                className="btn-primary w-full !py-3 inline-flex items-center justify-center gap-2"
              >
                <Star className="w-4 h-4" />
                Complete OTIFEF + rate supplier
              </button>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setDeliveryPo(null)}
                  className="btn-secondary flex-1 !py-2.5 text-sm"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void submitDelivery({ rateAfter: false })}
                  className="btn-secondary flex-1 !py-2.5 text-sm"
                >
                  Save OTIFEF only
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {receivePo && (
        <PoReceiveDialog
          po={receivePo}
          companyId={companyId}
          withAuth={withAuth}
          onClose={() => setReceivePo(null)}
          onDone={() => load()}
        />
      )}
    </div>
    </SuppliersPage>
  );
}


