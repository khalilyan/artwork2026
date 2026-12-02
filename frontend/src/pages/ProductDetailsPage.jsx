import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Icon from '../components/ui/Icon.jsx';
import DirectCheckoutModal from '../components/ui/DirectCheckoutModal.jsx';
import SeoMeta from '../components/ui/SeoMeta.jsx';
import { showArtworkNotification } from '../components/ui/ToastNotifications.jsx';
import NotFoundPage from './NotFoundPage.jsx';
import { addGuestCartItem, addToCartWithGuestFallback, api, isAuthorized } from '../services/api.js';
import { formatAmdPriceByUnit, formatCatalogProductPrice, getPriceAmount } from '../utils/currency.js';
import { compressImageFiles } from '../utils/imageUpload.js';
import { getProductBadgeLabel } from '../utils/productBadge.js';
import { getAbsoluteUrl, resolvePublicAssetUrl, siteName } from '../utils/seo.js';

const initialReviewLimit = 3;
const minimumSkeletonMs = 1700;
const horizontalSwipeThresholdPx = 44;
const downwardSwipeCloseThresholdPx = 96;
const emptyProduct = {
  id: '',
  name: '',
  description: '',
  gallery: [],
  roomSlugs: [],
  price: { currency: 'AMD', amount: null },
};

function normalizeReviews(nextReviews) {
  return (nextReviews ?? []).map((review, index) => ({
    id: review._id ?? `${review.username ?? review.name ?? 'review'}-${review.createdAt ?? index}`,
    name: review.username ?? review.name ?? 'ARTWORK ՀԱՃԱԽՈՐԴ',
    text: review.review ?? review.text ?? '',
    rate: Number(review.rate ?? 5),
    images: Array.isArray(review.images) ? review.images : [],
    createdAt: review.createdAt,
  }));
}

function uniqueProductsById(items) {
  const seenIds = new Set();

  return items.filter((item) => {
    const id = item.id ?? item.slug;

    if (!id || seenIds.has(id)) {
      return false;
    }

    seenIds.add(id);
    return true;
  });
}

function buildProductDetailsHref(product, fallbackRoomSlug = '', fallbackCategorySlug = 'all') {
  const productId = product.id ?? product.slug ?? product.productSlug;
  const roomSlug = product.roomSlugs?.[0] ?? product.roomSlug ?? fallbackRoomSlug;
  const categorySlug = product.categorySlug ?? product.type ?? fallbackCategorySlug ?? (roomSlug ? 'all' : '');

  if (!productId || !roomSlug) return '/products';
  return `/rooms/${roomSlug}/${categorySlug || 'all'}/${productId}`;
}

function normalizeTag(value) {
  return String(value ?? '').trim().toLowerCase();
}

function getProductTags(product) {
  return new Set([
    ...(product.hashtags ?? []),
    product.categorySlug,
    product.type,
    product.group,
  ].map((value) => normalizeTag(value)).filter(Boolean));
}

function getRelatedScore(sourceProduct, candidateProduct) {
  const sourceTags = getProductTags(sourceProduct);
  const candidateTags = getProductTags(candidateProduct);

  let score = 0;
  candidateTags.forEach((tag) => {
    if (sourceTags.has(tag)) score += 1;
  });

  if (sourceProduct.categorySlug && sourceProduct.categorySlug === candidateProduct.categorySlug) score += 2;
  if (sourceProduct.type && sourceProduct.type === candidateProduct.type) score += 1;

  return score;
}

function pickRelatedProducts(candidates, sourceProduct, maxCount = 3) {
  const scoredCandidates = candidates.map((item) => ({
    item,
    score: getRelatedScore(sourceProduct, item),
    randomOrder: Math.random(),
  }));

  const selectedItems = [];
  const selectedIds = new Set();

  const tagMatched = scoredCandidates
    .filter((entry) => entry.score > 0)
    .sort((first, second) => second.score - first.score || first.randomOrder - second.randomOrder);

  tagMatched.forEach(({ item }) => {
    if (selectedItems.length >= maxCount) return;
    const itemId = item.id ?? item.slug ?? item.productSlug;
    if (!itemId || selectedIds.has(itemId)) return;
    selectedIds.add(itemId);
    selectedItems.push(item);
  });

  if (selectedItems.length >= maxCount) {
    return selectedItems.slice(0, maxCount);
  }

  const randomFill = scoredCandidates
    .sort((first, second) => first.randomOrder - second.randomOrder)
    .map(({ item }) => item);

  randomFill.forEach((item) => {
    if (selectedItems.length >= maxCount) return;
    const itemId = item.id ?? item.slug ?? item.productSlug;
    if (!itemId || selectedIds.has(itemId)) return;
    selectedIds.add(itemId);
    selectedItems.push(item);
  });

  return selectedItems;
}

function ViewIcon({ className = '' }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function compressRoomImage(file) {
  return new Promise((resolve, reject) => {
    const imageUrl = URL.createObjectURL(file);
    const image = new Image();

    image.onload = () => {
      const maxSize = 1600;
      const scale = Math.min(1, maxSize / Math.max(image.naturalWidth, image.naturalHeight));
      const width = Math.round(image.naturalWidth * scale);
      const height = Math.round(image.naturalHeight * scale);
      const canvas = document.createElement('canvas');

      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').drawImage(image, 0, 0, width, height);
      URL.revokeObjectURL(imageUrl);
      resolve(canvas.toDataURL('image/jpeg', 0.9));
    };

    image.onerror = () => {
      URL.revokeObjectURL(imageUrl);
      reject(new Error('Չհաջողվեց կարդալ նկարը։'));
    };

    image.src = imageUrl;
  });
}

async function imageSourceToDataUrl(source) {
  const imageUrl = new URL(source, window.location.origin).href;
  const response = await fetch(imageUrl);

  if (!response.ok) {
    throw new Error('Չհաջողվեց բեռնել ապրանքի նկարը։');
  }

  const blob = await response.blob();

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Չհաջողվեց պատրաստել ապրանքի նկարը։'));
    reader.readAsDataURL(blob);
  });
}

function formatCooldownMessage(error) {
  if (error.status !== 429) return error.message;

  const secondsRemaining = Number(error.data?.error?.details?.secondsRemaining ?? 0);
  const cooldownHours = Number(error.data?.error?.details?.cooldownHours ?? 5);
  const cooldownText = Number.isFinite(cooldownHours) && cooldownHours > 0
    ? `${cooldownHours} ժամը մեկ`
    : 'սահմանված ընդմիջումից հետո';

  if (!Number.isFinite(secondsRemaining) || secondsRemaining <= 0) {
    return `AI նկարի գեներացումը հասանելի է յուրաքանչյուր ${cooldownText}։`;
  }

  const hours = Math.floor(secondsRemaining / 3600);
  const minutes = Math.ceil((secondsRemaining % 3600) / 60);
  const parts = [
    hours ? `${hours} ժ` : '',
    minutes ? `${minutes} ր` : '',
  ].filter(Boolean).join(' ');

  return `AI նկարի գեներացումը հասանելի է յուրաքանչյուր ${cooldownText}։ Կրկին փորձեք ${parts}-ից։`;
}

function StarRating({ value, onChange }) {
  return (
    <span className="details-star-rating" role="radiogroup" aria-label="Գնահատական">
      {Array.from({ length: 5 }).map((_, index) => {
        const rating = index + 1;
        return (
          <button
            className={rating <= value ? 'is-active' : ''}
            type="button"
            role="radio"
            aria-checked={rating === value}
            aria-label={`${rating} աստղ`}
            onClick={() => onChange(rating)}
            key={rating}
          >
            <Icon name={rating <= value ? 'star' : 'star_outline'} />
          </button>
        );
      })}
    </span>
  );
}

function ComplementaryProduct({ product, fallbackRoomSlug, fallbackCategorySlug }) {
  const primaryImage = product.image ?? product.images?.primary ?? product.images?.gallery?.[0] ?? '';
  const viewCount = Number(product.views ?? 0).toLocaleString('hy-AM');
  const badgeLabel = getProductBadgeLabel(product);
  const href = buildProductDetailsHref(product, fallbackRoomSlug, fallbackCategorySlug);
  const price = formatCatalogProductPrice(product);
  const oldPrice = product.oldPrice
    ? formatAmdPriceByUnit(product.oldPrice, Boolean(product.pricePerSquareMeter))
    : null;

  return (
    <a className="details-similar-card" href={href} data-cursor-target>
      <div className="details-similar-image-wrap">
        {badgeLabel ? <span className="details-similar-badge label-caps">{badgeLabel}</span> : null}
        <img className="details-similar-image" src={primaryImage} alt={product.name} />
      </div>
      <div className="details-similar-copy">
        <p className="label-caps details-similar-views">
          <ViewIcon className="details-view-icon" />
          Դիտումներ՝ {viewCount}
        </p>
        <h3>{product.name}</h3>
        <p>{product.description ?? product.type ?? 'ARTWORK ԿԱՀՈՒՅՔ'}</p>
      </div>
      <div className="details-similar-meta">
        <div>
          <span className="label-caps">Գին</span>
          {oldPrice ? <del>{oldPrice}</del> : null}
          <strong>{price}</strong>
        </div>
        <Icon name="arrow_forward" className="details-similar-arrow" />
      </div>
    </a>
  );
}

function ProductDetailsSkeleton() {
  return (
    <main className="product-details-page" lang="hy" aria-busy="true">
      <section className="details-hero container product-details-skeleton" aria-hidden="true">
        <div className="details-gallery">
          <div className="details-main-image details-skeleton-block" />
          <div className="details-thumbnails">
            {Array.from({ length: 4 }, (_, index) => (
              <span className="details-thumbnail details-skeleton-block" key={index} />
            ))}
          </div>
        </div>

        <aside className="details-summary">
          <span className="details-skeleton-line is-label" />
          <span className="details-skeleton-line is-title" />
          <span className="details-skeleton-line is-price" />
          <div className="details-options">
            <span className="details-skeleton-line is-label" />
            <span className="details-skeleton-line is-copy" />
          </div>
          <div className="details-description">
            <span className="details-skeleton-line is-label" />
            <span className="details-skeleton-line is-copy" />
            <span className="details-skeleton-line is-copy is-short" />
          </div>
          <div className="details-action-row">
            <span className="details-skeleton-button" />
            <span className="details-skeleton-icon" />
          </div>
          <span className="details-skeleton-button is-wide" />
          <span className="details-skeleton-line is-copy" />
          <span className="details-skeleton-line is-copy" />
        </aside>
      </section>

    </main>
  );
}

export default function ProductDetailsPage({ roomSlug, furnitureSlug, productId }) {
  const [product, setProduct] = useState(emptyProduct);
  const [isProductMissing, setIsProductMissing] = useState(false);
  const [activeImageIndex, setActiveImageIndex] = useState(0);
  const [isAdded, setIsAdded] = useState(false);
  const [isSaved, setIsSaved] = useState(false);
  const [reviewItems, setReviewItems] = useState(() => normalizeReviews([]));
  const [visibleReviewCount, setVisibleReviewCount] = useState(initialReviewLimit);
  const [selectedRating, setSelectedRating] = useState(0);
  const [reviewStatus, setReviewStatus] = useState('');
  const [reviewImages, setReviewImages] = useState([]);
  const [previewReviewImage, setPreviewReviewImage] = useState('');
  const [isShareOpen, setIsShareOpen] = useState(false);
  const [isGalleryPreviewOpen, setIsGalleryPreviewOpen] = useState(false);
  const [previewScale, setPreviewScale] = useState(1);
  const [previewOffset, setPreviewOffset] = useState({ x: 0, y: 0 });
  const [isDirectCheckoutOpen, setIsDirectCheckoutOpen] = useState(false);
  const [shareStatus, setShareStatus] = useState('');
  const [isRoomPreviewOpen, setIsRoomPreviewOpen] = useState(false);
  const [roomImage, setRoomImage] = useState('');
  const [roomImageName, setRoomImageName] = useState('');
  const [roomPreviewImage, setRoomPreviewImage] = useState('');
  const [roomPreviewStatus, setRoomPreviewStatus] = useState('');
  const [isGeneratingRoomPreview, setIsGeneratingRoomPreview] = useState(false);
  const [isImageGenerationEnabled, setIsImageGenerationEnabled] = useState(true);
  const [relatedProducts, setRelatedProducts] = useState([]);
  const [isProductLoading, setIsProductLoading] = useState(true);
  const mainImageTouchRef = useRef(null);
  const previewTouchRef = useRef(null);
  const previewImageRef = useRef(null);
  const previewGestureRef = useRef({ mode: null });
  const suppressGalleryOpenRef = useRef(false);
  const dimensionsText = product.dimensionsText ?? '';
  const productPriceAmount = getPriceAmount(product.price?.amount, product.priceAmount, product.price);
  const productPrice = formatAmdPriceByUnit(productPriceAmount, Boolean(product.pricePerSquareMeter));
  const oldPriceAmount = getPriceAmount(product.oldPrice?.amount, product.oldPriceAmount, product.oldPrice);
  const hasSalePrice = oldPriceAmount > 0 && oldPriceAmount > productPriceAmount;
  const oldProductPrice = hasSalePrice ? formatAmdPriceByUnit(oldPriceAmount, Boolean(product.pricePerSquareMeter)) : '';
  const badgeLabel = getProductBadgeLabel(product);
  const relatedFallbackRoomSlug = product.roomSlugs?.[0] ?? roomSlug ?? '';
  const relatedFallbackCategorySlug = product.categorySlug ?? product.type ?? furnitureSlug ?? 'all';

  useEffect(() => {
    let isCurrentRequest = true;
    let loadingTimer = null;
    const loadingStartedAt = performance.now();

    setIsProductLoading(true);
    setIsProductMissing(false);
    api.product(productId)
      .then(({ product: nextProduct }) => {
        if (!isCurrentRequest) return;

        if (!nextProduct?.id) {
          setProduct(emptyProduct);
          setReviewItems(normalizeReviews([]));
          setVisibleReviewCount(initialReviewLimit);
          setIsProductMissing(true);
          return;
        }

        setProduct(nextProduct);
        setReviewItems(normalizeReviews(nextProduct.reviews ?? []));
        setVisibleReviewCount(initialReviewLimit);
      })
      .catch(() => {
        if (!isCurrentRequest) return;

        setProduct(emptyProduct);
        setReviewItems(normalizeReviews([]));
        setVisibleReviewCount(initialReviewLimit);
        setIsProductMissing(true);
      })
      .finally(() => {
        const elapsed = performance.now() - loadingStartedAt;
        const remaining = Math.max(0, minimumSkeletonMs - elapsed);

        loadingTimer = window.setTimeout(() => {
          if (isCurrentRequest) setIsProductLoading(false);
        }, remaining);
      });

    return () => {
      isCurrentRequest = false;
      if (loadingTimer) window.clearTimeout(loadingTimer);
    };
  }, [productId]);

  useEffect(() => {
    if (!isAuthorized()) {
      setIsSaved(false);
      return;
    }

    api.account()
      .then(({ user }) => {
        setIsSaved((user.saved_items ?? []).some((savedProduct) => savedProduct.productSlug === product.id));
      })
      .catch(() => setIsSaved(false));
  }, [product.id]);

  useEffect(() => {
    const targetRoomSlug = product.roomSlugs?.[0] ?? roomSlug;
    if (!targetRoomSlug || !product.id) {
      setRelatedProducts([]);
      return;
    }

    api.products({ roomSlug: targetRoomSlug })
      .then(({ products: nextProducts }) => {
        const roomProducts = uniqueProductsById(nextProducts)
          .filter((item) => {
            const itemId = item.id ?? item.slug ?? item.productSlug;
            const itemRooms = Array.isArray(item.roomSlugs) ? item.roomSlugs : [];
            const itemRoomSlug = item.roomSlug ?? itemRooms[0] ?? '';

            return Boolean(itemId)
              && itemId !== product.id
              && (itemRoomSlug === targetRoomSlug || itemRooms.includes(targetRoomSlug));
          });

        const nextRelatedProducts = pickRelatedProducts(roomProducts, product, 3);

        setRelatedProducts(nextRelatedProducts);
      })
      .catch(() => {
        setRelatedProducts([]);
      });
  }, [product.categorySlug, product.group, product.hashtags, product.id, product.roomSlug, product.roomSlugs, product.type, roomSlug]);

  const productGallery = useMemo(() => {
    const images = Array.from(new Set([
      product.image,
      ...(product.gallery ?? []),
      product.hoverImage,
    ].filter(Boolean)));

    return images.slice(0, 5);
  }, [product.gallery, product.hoverImage, product.image]);

  useEffect(() => {
    setActiveImageIndex((currentIndex) => (productGallery.length ? Math.min(currentIndex, productGallery.length - 1) : 0));
  }, [productGallery.length]);

  useEffect(() => {
    document.querySelector('.details-thumbnail.is-active')?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
  }, [activeImageIndex]);

  const showImage = (nextIndex) => {
    if (!productGallery.length) return;

    setActiveImageIndex((nextIndex + productGallery.length) % productGallery.length);
  };

  const clampPreviewScale = (nextScale) => Math.min(4, Math.max(1, nextScale));

  const getTouchDistance = (firstTouch, secondTouch) => Math.hypot(
    secondTouch.clientX - firstTouch.clientX,
    secondTouch.clientY - firstTouch.clientY,
  );

  const clampPreviewOffset = (nextOffset, scale) => {
    if (scale <= 1.01) return { x: 0, y: 0 };

    const previewImage = previewImageRef.current;
    if (!previewImage) return nextOffset;

    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const imageWidth = previewImage.clientWidth;
    const imageHeight = previewImage.clientHeight;
    const maxX = Math.max(0, ((imageWidth * scale) - viewportWidth) / 2);
    const maxY = Math.max(0, ((imageHeight * scale) - viewportHeight) / 2);

    return {
      x: Math.max(-maxX, Math.min(maxX, nextOffset.x)),
      y: Math.max(-maxY, Math.min(maxY, nextOffset.y)),
    };
  };

  const resetPreviewTransform = () => {
    setPreviewScale(1);
    setPreviewOffset({ x: 0, y: 0 });
    previewGestureRef.current = { mode: null };
  };

  const trackTouchStart = (touchRef, event) => {
    if (event.touches.length !== 1) {
      touchRef.current = null;
      return;
    }

    const touch = event.touches[0];
    touchRef.current = { x: touch.clientX, y: touch.clientY };
  };

  const getTouchDelta = (touchRef, event) => {
    const start = touchRef.current;
    if (!start || event.changedTouches.length !== 1) {
      touchRef.current = null;
      return null;
    }

    const touch = event.changedTouches[0];
    touchRef.current = null;
    return {
      deltaX: touch.clientX - start.x,
      deltaY: touch.clientY - start.y,
    };
  };

  const handleMainImageTouchStart = (event) => {
    trackTouchStart(mainImageTouchRef, event);
  };

  const handleMainImageTouchEnd = (event) => {
    const delta = getTouchDelta(mainImageTouchRef, event);
    if (!delta) return;

    const { deltaX, deltaY } = delta;
    const isHorizontalSwipe = Math.abs(deltaX) >= horizontalSwipeThresholdPx
      && Math.abs(deltaX) > Math.abs(deltaY) * 1.15;

    if (isHorizontalSwipe) {
      suppressGalleryOpenRef.current = true;
      showImage(activeImageIndex + (deltaX < 0 ? 1 : -1));
    }
  };

  const handlePreviewTouchStart = (event) => {
    if (event.target.closest('button')) {
      previewTouchRef.current = null;
      previewGestureRef.current = { mode: null };
      return;
    }

    if (event.touches.length === 2) {
      const firstTouch = event.touches[0];
      const secondTouch = event.touches[1];
      previewTouchRef.current = null;
      previewGestureRef.current = {
        mode: 'pinch',
        startDistance: getTouchDistance(firstTouch, secondTouch),
        startScale: previewScale,
      };
      event.preventDefault();
      return;
    }

    if (previewScale > 1.01 && event.touches.length === 1) {
      const touch = event.touches[0];
      previewTouchRef.current = null;
      previewGestureRef.current = {
        mode: 'pan',
        panStartX: touch.clientX,
        panStartY: touch.clientY,
        startOffsetX: previewOffset.x,
        startOffsetY: previewOffset.y,
      };
      event.preventDefault();
      return;
    }

    previewGestureRef.current = { mode: null };

    trackTouchStart(previewTouchRef, event);
  };

  const handlePreviewTouchMove = (event) => {
    if (event.target.closest('button')) return;

    const gesture = previewGestureRef.current;

    if (gesture.mode === 'pinch' && event.touches.length === 2) {
      const firstTouch = event.touches[0];
      const secondTouch = event.touches[1];
      const currentDistance = getTouchDistance(firstTouch, secondTouch);
      const distanceRatio = gesture.startDistance > 0
        ? currentDistance / gesture.startDistance
        : 1;
      const nextScale = clampPreviewScale(gesture.startScale * distanceRatio);

      setPreviewScale(nextScale);
      setPreviewOffset((currentOffset) => clampPreviewOffset(currentOffset, nextScale));
      event.preventDefault();
      return;
    }

    if (gesture.mode === 'pan' && event.touches.length === 1) {
      const touch = event.touches[0];
      const nextOffset = clampPreviewOffset(
        {
          x: gesture.startOffsetX + (touch.clientX - gesture.panStartX),
          y: gesture.startOffsetY + (touch.clientY - gesture.panStartY),
        },
        previewScale,
      );

      setPreviewOffset(nextOffset);
      event.preventDefault();
    }
  };

  const handlePreviewTouchEnd = (event) => {
    if (event.target.closest('button')) {
      previewTouchRef.current = null;
      previewGestureRef.current = { mode: null };
      return;
    }

    const gesture = previewGestureRef.current;

    if (gesture.mode === 'pinch') {
      if (event.touches.length === 1 && previewScale > 1.01) {
        const touch = event.touches[0];
        previewGestureRef.current = {
          mode: 'pan',
          panStartX: touch.clientX,
          panStartY: touch.clientY,
          startOffsetX: previewOffset.x,
          startOffsetY: previewOffset.y,
        };
        return;
      }

      previewGestureRef.current = { mode: null };

      if (previewScale <= 1.01) {
        resetPreviewTransform();
      }
      return;
    }

    if (gesture.mode === 'pan' || previewScale > 1.01) {
      previewGestureRef.current = { mode: null };
      previewTouchRef.current = null;
      return;
    }

    const delta = getTouchDelta(previewTouchRef, event);
    if (!delta) return;

    const { deltaX, deltaY } = delta;
    const isDownwardClose = deltaY >= downwardSwipeCloseThresholdPx
      && Math.abs(deltaY) > Math.abs(deltaX) * 1.1;

    if (isDownwardClose) {
      setIsGalleryPreviewOpen(false);
      return;
    }

    const isHorizontalSwipe = Math.abs(deltaX) >= horizontalSwipeThresholdPx
      && Math.abs(deltaX) > Math.abs(deltaY) * 1.15;

    if (isHorizontalSwipe) {
      showImage(activeImageIndex + (deltaX < 0 ? 1 : -1));
    }
  };

  useEffect(() => {
    if (!isGalleryPreviewOpen) {
      resetPreviewTransform();
      return;
    }

    resetPreviewTransform();
  }, [activeImageIndex, isGalleryPreviewOpen]);

  const handleReviewPreviewTouchEnd = (event) => {
    const delta = getTouchDelta(previewTouchRef, event);
    if (!delta) return;

    const { deltaX, deltaY } = delta;
    const isDownwardClose = deltaY >= downwardSwipeCloseThresholdPx
      && Math.abs(deltaY) > Math.abs(deltaX) * 1.1;

    if (isDownwardClose) {
      setPreviewReviewImage('');
    }
  };

  const openGalleryPreview = () => {
    if (productGallery.length) setIsGalleryPreviewOpen(true);
  };

  const addToCart = async () => {
    try {
      await addToCartWithGuestFallback(
        { productSlug: product.id, quantity: 1 },
        () => addGuestCartItem(product, 1),
      );
      setIsAdded(true);
      showArtworkNotification(`${product.name} ավելացվեց զամբյուղում`);
      window.setTimeout(() => setIsAdded(false), 1800);
    } catch (error) {
      setReviewStatus(error.message);
      showArtworkNotification(error.message, 'error');
    }
  };

  const toggleSavedProduct = async () => {
    if (!isAuthorized()) {
      window.location.href = `/auth?mode=signup&redirect=${encodeURIComponent(window.location.pathname + window.location.search + window.location.hash)}`;
      return;
    }

    try {
      if (isSaved) {
        await api.removeSavedItem(product.id);
        setIsSaved(false);
        showArtworkNotification(`${product.name} հեռացվեց պահպանվածներից`);
        return;
      }

      await api.addSavedItem({ productSlug: product.id });
      setIsSaved(true);
      showArtworkNotification(`${product.name} ավելացվեց պահպանվածներում`);
    } catch (error) {
      showArtworkNotification(error.message, 'error');
    }
  };

  const submitReview = async (event) => {
    event.preventDefault();

    if (!isAuthorized()) {
      window.location.href = `/auth?redirect=${encodeURIComponent(window.location.pathname + window.location.search + window.location.hash)}`;
      return;
    }

    const form = event.currentTarget;
    const formData = new FormData(form);

    if (selectedRating < 1) {
      setReviewStatus('Խնդրում ենք ընտրել գնահատականը։');
      return;
    }

    const payload = { ...Object.fromEntries(formData.entries()), rate: selectedRating, images: reviewImages };

    try {
      const result = await api.createReview(product.id, payload);
      setReviewItems(normalizeReviews(result.reviews));
      setVisibleReviewCount(initialReviewLimit);
      setReviewStatus('Կարծիքը ուղարկված է։');
      showArtworkNotification('Կարծիքը ուղարկված է');
      setReviewImages([]);
      form.reset();
      setSelectedRating(0);
    } catch (error) {
      setReviewStatus(error.message);
      showArtworkNotification(error.message, 'error');
    }
  };

  const selectReviewImages = async (event) => {
    const remainingSlots = Math.max(0, 4 - reviewImages.length);

    if (!remainingSlots) {
      event.target.value = '';
      return;
    }

    try {
      setReviewStatus('Նկարները պատրաստվում են...');
      const nextImages = await compressImageFiles(event.target.files, remainingSlots);
      setReviewImages((currentImages) => [...currentImages, ...nextImages].slice(0, 4));
      setReviewStatus('');
    } catch (error) {
      setReviewStatus(error.message);
      showArtworkNotification(error.message, 'error');
    } finally {
      event.target.value = '';
    }
  };

  const removeReviewImage = (image) => {
    setReviewImages((currentImages) => currentImages.filter((currentImage) => currentImage !== image));
  };

  const productUrl = typeof window === 'undefined' ? '' : window.location.href;
  const encodedProductUrl = encodeURIComponent(productUrl);
  const shareText = `Դիտեք ${product.name} ARTWORK-ից՝ ${productPrice}`;
  const encodedShareText = encodeURIComponent(shareText);
  const metaImage = productGallery[0] ?? product.image;
  const metaDescription = [
    productPrice,
    product.description,
  ].filter(Boolean).join(' · ');
  const productSchema = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: product.name,
    description: product.description,
    image: productGallery.map((image) => resolvePublicAssetUrl(image)),
    brand: {
      '@type': 'Brand',
      name: siteName,
    },
    sku: product.id,
    offers: {
      '@type': 'Offer',
      url: getAbsoluteUrl(productUrl || window.location.pathname),
      priceCurrency: product.price?.currency ?? 'AMD',
      price: productPriceAmount,
      availability: 'https://schema.org/InStock',
      itemCondition: 'https://schema.org/NewCondition',
    },
  };
  const visibleReviews = reviewItems.slice(0, visibleReviewCount);
  const hasMoreReviews = reviewItems.length > visibleReviewCount;

  const copyProductLink = async () => {
    try {
      await navigator.clipboard.writeText(productUrl);
      setShareStatus('Հղումը պատճենված է։');
      showArtworkNotification('Ապրանքի հղումը պատճենված է');
    } catch {
      setShareStatus('Չհաջողվեց պատճենել։ Խնդրում ենք պատճենել հղումը ձեռքով։');
      showArtworkNotification('Չհաջողվեց պատճենել հղումը', 'error');
    }
  };

  const selectRoomImage = async (event) => {
    const file = event.target.files?.[0];

    if (!file) {
      return;
    }

    try {
      setRoomPreviewStatus('Նկարը պատրաստվում է...');
      setRoomImage(await compressRoomImage(file));
      setRoomImageName(file.name);
      setRoomPreviewImage('');
      setRoomPreviewStatus('');
    } catch (error) {
      setRoomPreviewStatus(error.message);
      showArtworkNotification(error.message, 'error');
    } finally {
      event.target.value = '';
    }
  };

  const generateRoomPreview = async () => {
    if (!isImageGenerationEnabled) {
      setRoomPreviewStatus('AI image generation is currently disabled.');
      return;
    }

    if (!roomImage) {
      setRoomPreviewStatus('Խնդրում ենք ընտրել կամ նկարել սենյակը։');
      return;
    }

    const productImage = productGallery[activeImageIndex] ?? productGallery[0] ?? product.image;
    try {
      setIsGeneratingRoomPreview(true);
      setRoomPreviewStatus('AI-ն տեղադրում է կահույքը ձեր սենյակում...');
      const productImageUrl = await imageSourceToDataUrl(productImage);
      const result = await api.visualizeProductInRoom({
        roomImage,
        productImageUrl,
        productName: product.name,
        productDescription: product.description,
      });
      setRoomPreviewImage(result.image);
      setRoomPreviewStatus('Պատրաստ է։');
      showArtworkNotification('AI սենյակի նախադիտումը պատրաստ է');
    } catch (error) {
      const message = formatCooldownMessage(error);
      setRoomPreviewStatus(message);
      showArtworkNotification(message, 'error');
    } finally {
      setIsGeneratingRoomPreview(false);
    }
  };

  const shareDialog = isShareOpen && typeof document !== 'undefined' ? createPortal(
    <div className="details-share-dialog" role="dialog" aria-modal="true" aria-label="Կիսվել ապրանքով">
      <div>
        <button className="details-share-close" type="button" onClick={() => setIsShareOpen(false)} aria-label="Փակել կիսվելու պատուհանը">
          <Icon name="close" />
        </button>
        <h3>Կիսվել այս կահույքով</h3>
        <p>{product.name}</p>
        {shareStatus ? <span className="label-caps">{shareStatus}</span> : null}
        <div className="details-share-options">
          <a className="label-caps" href={`https://www.facebook.com/sharer/sharer.php?u=${encodedProductUrl}`} target="_blank" rel="noreferrer">Facebook</a>
          <a className="label-caps" href={`https://twitter.com/intent/tweet?url=${encodedProductUrl}&text=${encodedShareText}`} target="_blank" rel="noreferrer">X / Twitter</a>
          <a className="label-caps" href={`https://www.linkedin.com/sharing/share-offsite/?url=${encodedProductUrl}`} target="_blank" rel="noreferrer">LinkedIn</a>
          <button className="label-caps" type="button" onClick={copyProductLink}>Պատճենել հղումը</button>
        </div>
      </div>
    </div>,
    document.body,
  ) : null;

  const roomPreviewDialog = isRoomPreviewOpen && typeof document !== 'undefined' ? createPortal(
    <div className="details-ai-dialog" role="dialog" aria-modal="true" aria-label="Տեսնել իմ սենյակում">
      <div>
        <button className="details-share-close" type="button" onClick={() => setIsRoomPreviewOpen(false)} aria-label="Փակել AI նախադիտումը">
          <Icon name="close" />
        </button>
        <div className="details-ai-heading">
          <p className="label-caps">ԱՐՀԵՍՏԱԿԱՆ ԲԱՆԱԿԱՆՈՒԹՅԱՄԲ ԴԻՏՈՒՄ</p>
          <h3>Տեսնել իմ սենյակում</h3>
        </div>
        <div className="details-ai-grid">
          <div className="details-ai-controls">
            <img src={productGallery[activeImageIndex] ?? productGallery[0]} alt={product.name} />
            <div className="details-ai-upload-row">
              <label className="details-ai-upload label-caps">
                Ընտրել սենյակի նկար
                <input type="file" accept="image/png,image/jpeg,image/webp" onChange={selectRoomImage} />
              </label>
              <label className="details-ai-upload label-caps">
                Բացել տեսախցիկը
                <input type="file" accept="image/*" capture="environment" onChange={selectRoomImage} />
              </label>
            </div>
            {roomImage ? (
              <div className="details-ai-room-thumb">
                <img src={roomImage} alt={roomImageName || 'Սենյակի նկար'} />
                <span className="label-caps">{roomImageName || 'Ընտրված նկար'}</span>
              </div>
            ) : null}
            <button className="details-ai-generate label-caps" type="button" onClick={generateRoomPreview} disabled={isGeneratingRoomPreview}>
              {isGeneratingRoomPreview ? 'Գեներացվում է...' : 'Գեներացնել'}
              <Icon name="auto_awesome" />
            </button>
            {roomPreviewStatus ? <p>{roomPreviewStatus}</p> : null}
          </div>
          <div className="details-ai-result">
            {roomPreviewImage ? (
              <>
                <img src={roomPreviewImage} alt={`${product.name} ձեր սենյակում`} />
                <a className="details-ai-download label-caps" href={roomPreviewImage} download={`${product.id}-room-preview.png`}>
                  Ներբեռնել արդյունքը
                  <Icon name="download" />
                </a>
              </>
            ) : (
              <div>
                <Icon name="image" />
                <p>Արդյունքը կհայտնվի այստեղ</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  ) : null;

  const galleryPreviewDialog = isGalleryPreviewOpen && typeof document !== 'undefined' ? createPortal(
    <div
      className={`details-image-preview${previewScale > 1.01 ? ' is-zoomed' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="Դիտել ապրանքի նկարը"
      onTouchStart={handlePreviewTouchStart}
      onTouchMove={handlePreviewTouchMove}
      onTouchEnd={handlePreviewTouchEnd}
      onTouchCancel={() => {
        previewTouchRef.current = null;
        previewGestureRef.current = { mode: null };
      }}
    >
      <button className="details-preview-close" type="button" onClick={() => setIsGalleryPreviewOpen(false)} aria-label="Փակել նկարը">
        <Icon name="close" />
      </button>
      <button className="details-preview-arrow is-prev" type="button" onClick={() => showImage(activeImageIndex - 1)} aria-label="Նախորդ նկար">
        <Icon name="arrow_back" />
      </button>
      <img
        ref={previewImageRef}
        src={productGallery[activeImageIndex] ?? product.image}
        alt={product.name}
        style={{ transform: `translate3d(${previewOffset.x}px, ${previewOffset.y}px, 0) scale(${previewScale})` }}
      />
      <button className="details-preview-arrow is-next" type="button" onClick={() => showImage(activeImageIndex + 1)} aria-label="Հաջորդ նկար">
        <Icon name="arrow_forward" />
      </button>
    </div>,
    document.body,
  ) : null;

  const reviewImagePreviewDialog = previewReviewImage && typeof document !== 'undefined' ? createPortal(
    <div
      className="details-image-preview"
      role="dialog"
      aria-modal="true"
      aria-label="Դիտել հաճախորդի նկարը"
      onTouchStart={(event) => trackTouchStart(previewTouchRef, event)}
      onTouchEnd={handleReviewPreviewTouchEnd}
      onTouchCancel={() => {
        previewTouchRef.current = null;
      }}
    >
      <button className="details-preview-close" type="button" onClick={() => setPreviewReviewImage('')} aria-label="Փակել նկարը">
        <Icon name="close" />
      </button>
      <img src={previewReviewImage} alt="Հաճախորդի սենյակի մեծացված նկար" />
    </div>,
    document.body,
  ) : null;

  const shareProduct = async () => {
    if (navigator.share) {
      try {
        await navigator.share({ title: product.name, text: shareText, url: productUrl });
        return;
      } catch {
        // Keep dialog open if native sharing is cancelled.
      }
    }

    setIsShareOpen(true);
  };

  if (isProductLoading) {
    return <ProductDetailsSkeleton />;
  }

  if (isProductMissing || !product.id) {
    return <NotFoundPage />;
  }

  return (
    <main className="product-details-page" lang="hy">
      <SeoMeta
        title={`${product.name} | ARTWORK`}
        description={metaDescription}
        image={metaImage}
        url={productUrl}
        type="product"
        keywords={`${product.name}, ARTWORK Furniture, designer furniture Armenia, custom furniture, luxury furniture`}
        jsonLd={productSchema}
        priceAmount={productPriceAmount}
        priceCurrency={product.price?.currency ?? 'AMD'}
      />
      <section className="details-hero container">
        <div className="details-gallery">
          <div
            className="details-main-image parallax-container"
            onTouchStart={handleMainImageTouchStart}
            onTouchEnd={handleMainImageTouchEnd}
            onTouchCancel={() => {
              mainImageTouchRef.current = null;
            }}
          >
            <img
              className="details-parallax-image"
              data-detail-parallax
              src={productGallery[activeImageIndex] ?? product.image}
              alt={product.name}
              key={productGallery[activeImageIndex] ?? product.image}
              role="button"
              tabIndex="0"
              onClick={() => {
                if (suppressGalleryOpenRef.current) {
                  suppressGalleryOpenRef.current = false;
                  return;
                }

                openGalleryPreview();
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  openGalleryPreview();
                }
              }}
            />
            <button className="details-gallery-arrow is-prev" type="button" onClick={() => showImage(activeImageIndex - 1)} aria-label="Նախորդ նկար">
              <span className="label-caps">Նախորդ</span>
              <i />
            </button>
            <button className="details-gallery-arrow is-next" type="button" onClick={() => showImage(activeImageIndex + 1)} aria-label="Հաջորդ նկար">
              <i />
              <span className="label-caps">Հաջորդ</span>
            </button>
          </div>
          <div className="details-thumbnails">
            {productGallery.map((image, index) => (
              <button className={`details-thumbnail ${index === activeImageIndex ? 'is-active' : ''}`} type="button" onClick={() => showImage(index)} key={image}>
                <img src={image} alt={`${product.name} փոքր նկար ${index + 1}`} />
              </button>
            ))}
          </div>
        </div>

        <aside className="details-summary">
          <div className="details-meta-row">
            <p className="label-caps details-views-label"><ViewIcon className="details-view-icon" />Դիտումներ՝ {Number(product.views ?? 0).toLocaleString('hy-AM')}</p>
            {badgeLabel ? <span className="details-sale-badge label-caps">{badgeLabel}</span> : null}
          </div>
          <h1>{product.name}</h1>
          <div className="details-price">
            {hasSalePrice ? <del>{oldProductPrice}</del> : null}
            <strong>{productPrice}</strong>
          </div>
          <div className="details-description">
            <span className="label-caps">ՆԿԱՐԱԳՐՈՒԹՅՈՒՆ</span>
            <p>{product.description}</p>
          </div>
          {dimensionsText ? (
            <div className="details-dimensions" aria-label="Չափեր">
              <span className="label-caps">ՉԱՓԵՐ</span>
              <p>{dimensionsText}</p>
            </div>
          ) : null}
          <div className="details-action-row">
            <button className={`details-cart-button label-caps ${isAdded ? 'is-added' : ''}`} type="button" onClick={addToCart}>
              {isAdded ? 'Ավելացված է' : 'Ավելացնել զամբյուղ'}
              <Icon name={isAdded ? 'check' : 'arrow_forward'} />
            </button>
            <button
              className={`details-save-button ${isSaved ? 'is-saved' : ''}`}
              type="button"
              onClick={toggleSavedProduct}
              aria-label={isSaved ? 'Հեռացնել պահպանվածներից' : 'Պահպանել ապրանքը'}
            >
              <Icon name="favorite" />
            </button>
          </div>
          <button className="details-buy-button label-caps" type="button" onClick={() => setIsDirectCheckoutOpen(true)}>
            Գնել
            <Icon name="shopping_bag" />
          </button>
          {isImageGenerationEnabled ? (
            <>
              <button className="details-ai-button label-caps" type="button" onClick={() => setIsRoomPreviewOpen(true)}>
                Տեսնել իմ սենյակում
                <Icon name="auto_awesome" />
              </button>
              {roomPreviewDialog}
            </>
          ) : null}
          <button className="details-share-button" type="button" onClick={shareProduct}>
            Կիսվել այս կահույքով
            <Icon name="ios_share" />
          </button>
          {shareDialog}
          {galleryPreviewDialog}
          <DirectCheckoutModal
            isOpen={isDirectCheckoutOpen}
            title={product.name}
            total={product.price?.amount ?? product.priceAmount ?? product.price}
            items={[{ productSlug: product.id, quantity: 1 }]}
            onClose={() => setIsDirectCheckoutOpen(false)}
          />
        </aside>
      </section>

      <section className="details-reviews container">
        <div className="details-reviews-header">
          <h2>Հաճախորդների կարծիքներ</h2>
        </div>

        <div className="details-review-form">
          <h3>Կիսվեք ձեր կարծիքով</h3>
          {reviewStatus ? <p>{reviewStatus}</p> : null}
          <form onSubmit={submitReview}>
            <label className="details-rating-field">
              <span className="label-caps">Գնահատական</span>
              <StarRating value={selectedRating} onChange={setSelectedRating} />
              <input name="rate" type="hidden" value={selectedRating} readOnly />
            </label>
            <label className="details-review-comment-field">
              <span className="label-caps">Ձեր կարծիքը</span>
              <div className="details-review-textarea-wrap">
                <textarea name="review" rows="3" placeholder="Գրեք ձեր տպավորությունը այս կահույքի մասին..." required />
                <div className="details-review-input-actions">
                  <label className="details-review-input-icon" title="Կցել նկարներ">
                    <Icon name="attach_file" />
                    <input aria-label="Կցել նկարներ" type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={selectReviewImages} />
                  </label>
                  <label className="details-review-input-icon" title="Բացել տեսախցիկը">
                    <Icon name="photo_camera" />
                    <input aria-label="Բացել տեսախցիկը" type="file" accept="image/*" capture="environment" onChange={selectReviewImages} />
                  </label>
                </div>
              </div>
            </label>
            <div className="details-review-upload">
              {reviewImages.length ? <span className="label-caps">Կցված նկարներ</span> : null}
              {reviewImages.length ? (
                <div className="details-review-thumbs">
                  {reviewImages.map((image, index) => (
                    <span className="details-review-thumb" key={`${image.slice(0, 32)}-${index}`}>
                      <button type="button" onClick={() => setPreviewReviewImage(image)} aria-label={`Մեծացնել սենյակի նկար ${index + 1}`}>
                        <img src={image} alt={`Սենյակի նկար ${index + 1}`} />
                      </button>
                      <button type="button" onClick={() => removeReviewImage(image)} aria-label="Հեռացնել նկարը">
                        <Icon name="close" />
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
            <button className="details-review-submit label-caps" type="submit">Ուղարկել կարծիքը</button>
          </form>
        </div>

        <div className="details-review-list">
          {visibleReviews.length ? visibleReviews.map((review) => (
            <article className="details-review" key={review.id}>
              <div className="details-review-author">
                <span><Icon name="person" /></span>
                <div>
                  <p className="label-caps">{review.name}</p>
                  <div aria-label={`${review.rate} աստղ գնահատական`}>
                    {Array.from({ length: 5 }).map((_, index) => (
                      <span className={index < review.rate ? 'is-active' : ''} key={index}>
                        <Icon name="star" />
                      </span>
                    ))}
                  </div>
                </div>
              </div>
              <p>&ldquo;{review.text}&rdquo;</p>
              {review.images?.length ? (
                <div className="details-review-gallery">
                  {review.images.map((image, index) => (
                    <button type="button" onClick={() => setPreviewReviewImage(image)} aria-label={`Մեծացնել հաճախորդի նկար ${index + 1}`} key={`${review.id}-${index}`}>
                      <img src={image} alt={`Հաճախորդի սենյակի նկար ${index + 1}`} />
                    </button>
                  ))}
                </div>
              ) : null}
            </article>
          )) : <p className="details-empty-reviews">Դեռ կարծիքներ չկան։ Եղեք առաջինը։</p>}
        </div>
        {reviewImagePreviewDialog}

        {hasMoreReviews ? (
          <button className="details-load-more label-caps" type="button" onClick={() => setVisibleReviewCount((count) => count + initialReviewLimit)}>
            Ցուցադրել ավելին
            <Icon name="arrow_forward" />
          </button>
        ) : null}
      </section>

      <section className="details-image-stack container">
        {productGallery.slice(0, 5).map((image, index) => (
          <div className={`details-stack-item ${index % 2 ? 'is-offset' : ''}`} key={`${image}-${index}`}>
            <img src={image} alt={`${product.name} լրացուցիչ տեսք ${index + 1}`} />
          </div>
        ))}
      </section>

      <section className="details-complementary container">
        <div className="details-complementary-header">
          <h2>Նման կահույք</h2>
          <a className="label-caps" href={`/rooms/${roomSlug}/${furnitureSlug}`}>ԴԻՏԵԼ ԱՄԲՈՂՋ ԲԱԺԻՆԸ</a>
        </div>
        <div className="details-complementary-grid">
          {relatedProducts.map((item, index) => (
            <ComplementaryProduct
              product={item}
              fallbackRoomSlug={relatedFallbackRoomSlug}
              fallbackCategorySlug={relatedFallbackCategorySlug}
              key={item.id ?? item.slug ?? `${item.name}-${index}`}
            />
          ))}
        </div>
      </section>
    </main>
  );
}
