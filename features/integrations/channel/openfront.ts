import crypto from "crypto";
import { GraphQLClient, gql } from "graphql-request";
import { keystoneContext } from '@/features/keystone/context';
import { openFrontChannelEvents } from '../openfront-webhook-topics';
import { buildOpenFrontOAuthUrl } from '../lib/openfront-oauth-url';
import { pickOpenFrontPrice } from '../lib/openfront-price';

interface OpenFrontPlatform {
  id?: string;
  domain: string;
  accessToken: string;
  refreshToken?: string;
  tokenExpiresAt?: Date | string;
  appKey?: string;
  appSecret?: string;
  webhookSecret?: string;
  resourceId?: string;
}

interface SearchProductsArgs {
  searchEntry: string;
  after?: string;
}

interface GetProductArgs {
  productId: string;
  variantId?: string;
}

interface CreatePurchaseArgs {
  cartItems: any[];
  shipping: any;
  notes?: string;
  idempotencyKey?: string;
}

interface CreateWebhookArgs {
  endpoint: string;
  events: string[];
}

interface DeleteWebhookArgs {
  webhookId: string;
}

export const CHANNEL_TOKEN_REJECTED =
  "The supplier did not accept this channel's access token. Nothing was ordered. Reconnect the channel or save a new access token, then place the order again.";

// Helper function to get fresh access token with proper OAuth 2.0 flow
const getFreshAccessToken = async (platform: OpenFrontPlatform) => {
  // Get channel with OAuth credentials from database
  const channels = await keystoneContext.sudo().query.Channel.findMany({
    where: {
      domain: { equals: platform.domain },
      accessToken: { equals: platform.accessToken }
    },
    query: 'id refreshToken tokenExpiresAt platform { appKey appSecret }'
  });

  if (!channels || channels.length === 0) {
    return platform.accessToken;
  }

  const channel = channels[0];
  
  // If we have a refresh token, check if we need to refresh
  if (channel.refreshToken) {
    // Check if access token has expired (if we have expiry info)
    let shouldRefresh = false;

    if (channel.tokenExpiresAt) {
      const expiresAt = typeof channel.tokenExpiresAt === 'string'
        ? new Date(channel.tokenExpiresAt)
        : channel.tokenExpiresAt;

      const now = new Date();
      shouldRefresh = expiresAt <= now;
    } else {
      // If no expiry info, assume token needs refresh
      shouldRefresh = true;
    }

    if (shouldRefresh) {
      // Use refresh token to get new access token
      const tokenUrl = `${platform.domain}/api/oauth/token`;

      const formData = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: channel.refreshToken,
        client_id: channel.platform?.appKey || "",
        client_secret: channel.platform?.appSecret || "",
      });

      const response = await fetch(tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formData,
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Failed to refresh access token: ${response.statusText} - ${errorText}`);
      }

      const tokenData = await response.json();
      const { access_token, refresh_token, expires_in } = tokenData;

      // Update stored access token and expiry in database
      try {
        await keystoneContext.sudo().query.Channel.updateOne({
          where: { id: channel.id },
          data: {
            accessToken: access_token,
            ...(refresh_token && { refreshToken: refresh_token }),
            ...(expires_in && { tokenExpiresAt: new Date(Date.now() + (expires_in * 1000)) })
          }
        });
      } catch (error) {
        // Continue with the request even if database update fails
      }

      return access_token;
    } else {
      // Token hasn't expired yet, use existing one
      return platform.accessToken;
    }
  }

  // If no refresh token, just use the access token as-is
  return platform.accessToken;
};

// Helper function to create OpenFront GraphQL client with fresh token
const createOpenFrontClient = async (platform: OpenFrontPlatform) => {
  const freshAccessToken = await getFreshAccessToken(platform);

  return new GraphQLClient(
    `${platform.domain}/api/graphql`,
    {
      headers: {
        "Authorization": `Bearer ${freshAccessToken}`,
        "Content-Type": "application/json",
      },
    }
  );
};

// Helper function to get product image URL
// imagePath is a relative path (e.g., "/images/product.jpg") that needs domain prepended
// image.url is an absolute S3 URL that can be used directly
const getProductImageUrl = (productImage: any, domain: string): string | null => {
  if (productImage?.imagePath) {
    return `${domain}${productImage.imagePath}`;
  }
  return productImage?.image?.url || null;
};

// Function to search products for fulfillment
export async function searchProductsFunction({ 
  platform, 
  searchEntry, 
  after 
}: { 
  platform: OpenFrontPlatform; 
  searchEntry: string; 
  after?: string; 
}) {
  const openFrontClient = await createOpenFrontClient(platform);

  const gqlQuery = gql`
    query SearchChannelProducts($where: ProductWhereInput, $take: Int, $skip: Int) {
      products(where: $where, take: $take, skip: $skip, orderBy: { createdAt: desc }) {
        id
        title
        handle
        productImages {
          image {
            url
          }
          imagePath
        }
        productVariants {
          id
          title
          sku
          inventoryQuantity
          prices {
            id
            amount
            currency {
              code
            }
          }
        }
        status
      }
      productsCount(where: $where)
    }
  `;

  // Build search filter - only show products available for fulfillment
  const where: any = {
    status: { equals: "published" },
    productVariants: {
      some: {
        inventoryQuantity: { gt: 0 } // Only products with inventory
      }
    }
  };

  if (searchEntry && searchEntry.trim()) {
    where.OR = [
      { title: { contains: searchEntry, mode: "insensitive" } },
      { handle: { contains: searchEntry, mode: "insensitive" } },
      { productVariants: { some: { sku: { contains: searchEntry, mode: "insensitive" } } } }
    ];
  }

  // Handle pagination
  const take = 15;
  const skip = after ? parseInt(Buffer.from(after, 'base64').toString()) : 0;

  const { products, productsCount } = await openFrontClient.request(gqlQuery, {
    where,
    take,
    skip,
  }) as any;

  if (!products || products.length === 0) {
    throw new Error("No fulfillment products found from OpenFront");
  }

  // Transform products to Openship channel format
  const transformedProducts = products.flatMap((product: any) => 
    product.productVariants
      .filter((variant: any) => variant.inventoryQuantity > 0) // Only variants with inventory
      .map((variant: any) => {
        const firstPrice = pickOpenFrontPrice(variant.prices);
        const firstImage = product.productImages[0];
        
        return {
          image: getProductImageUrl(firstImage, platform.domain),
          title: `${product.title} - ${variant.title}`,
          productId: product.id,
          variantId: variant.id,
          price: firstPrice ? (firstPrice.amount / 100).toFixed(2) : "0.00", // Convert from cents
          availableForSale: true, // Already filtered above
          inventory: variant.inventoryQuantity,
          inventoryTracked: true,
          productLink: `https://${platform.domain}/products/${product.handle}`,
          cursor: Buffer.from((skip + products.indexOf(product) + 1).toString()).toString('base64'),
        };
      })
  );

  const hasNextPage = skip + take < productsCount;
  const endCursor = hasNextPage ? Buffer.from((skip + take).toString()).toString('base64') : null;

  return { 
    products: transformedProducts, 
    pageInfo: {
      hasNextPage,
      endCursor
    }
  };
}

// Function to get a specific product for fulfillment
export async function getProductFunction({
  platform,
  productId,
  variantId,
  currency,
}: {
  platform: OpenFrontPlatform;
  productId: string;
  variantId?: string;
  currency?: string;
}) {
  const openFrontClient = await createOpenFrontClient(platform);

  const gqlQuery = gql`
    query GetChannelProduct(
      $productId: ID!
      $variantWhere: ProductVariantWhereInput
      $priceWhere: MoneyAmountWhereInput
    ) {
      product(where: { id: $productId }) {
        id
        title
        handle
        productImages {
          image {
            url
          }
          imagePath
        }
        productVariants(where: $variantWhere) {
          id
          title
          sku
          inventoryQuantity
          prices(where: $priceWhere) {
            id
            amount
            currency {
              code
            }
          }
        }
        status
      }
    }
  `;

  const currencyCode = String(currency || '').trim().toLowerCase();
  const { product } = await openFrontClient.request(gqlQuery, {
    productId,
    variantWhere: variantId ? { id: { equals: variantId } } : {},
    priceWhere: currencyCode
      ? { currency: { code: { equals: currencyCode } } }
      : {},
  }) as any;

  if (!product || product.status !== "published") {
    throw new Error("Product not available for fulfillment from OpenFront");
  }

  const variant = variantId 
    ? product.productVariants.find((v: any) => v.id === variantId)
    : product.productVariants[0];

  if (!variant || variant.inventoryQuantity <= 0) {
    throw new Error("Product variant not available for fulfillment from OpenFront");
  }

  const firstPrice = pickOpenFrontPrice(variant.prices, currencyCode);
  const firstImage = product.productImages[0];

  const transformedProduct = {
    image: getProductImageUrl(firstImage, platform.domain),
    title: `${product.title} - ${variant.title}`,
    productId: product.id,
    variantId: variant.id,
    price: firstPrice ? (firstPrice.amount / 100).toFixed(2) : "0.00",
    availableForSale: true,
    inventory: variant.inventoryQuantity,
    inventoryTracked: true,
    productLink: `https://${platform.domain}/products/${product.handle}`,
  };

  return { product: transformedProduct };
}

// Function to create a purchase order (fulfillment order)
export async function createPurchaseFunction({
  platform,
  cartItems,
  shipping,
  idempotencyKey,
}: {
  platform: OpenFrontPlatform;
  cartItems: any[];
  shipping: any;
  notes?: string;
  idempotencyKey?: string;
}) {
  // Never buy from the supplier with a made-up address.
  const missing = [
    ["first name", shipping?.firstName],
    ["last name", shipping?.lastName],
    ["street address", shipping?.address1],
    ["city", shipping?.city],
    ["state", shipping?.state || shipping?.province],
    ["ZIP", shipping?.zip],
    ["country", shipping?.country],
  ].filter(([, value]) => !String(value || "").trim()).map(([label]) => label);
  if (missing.length) {
    throw new Error(`Order is missing its shipping ${missing.join(", ")}`);
  }

  const openFrontClient = await createOpenFrontClient(platform);

  // An OpenFront store answers a token it does not accept as an anonymous visitor,
  // and the purchase then fails later with an unrelated cart error. Check first:
  // nothing has been bought at this point, so the caller can safely retry.
  const { authenticatedItem } = await openFrontClient.request(gql`
    query ChannelTokenCheck {
      authenticatedItem {
        __typename
      }
    }
  `) as any;
  if (!authenticatedItem) {
    return {
      purchaseId: null,
      orderNumber: null,
      totalPrice: "0.00",
      url: null,
      lineItems: [],
      status: "error",
      notPlaced: true,
      error: CHANNEL_TOKEN_REJECTED,
    };
  }

  try {
    // Step 1: Get region data with currency ID and taxRate (like storefront does)
    const currencyCode = (shipping?.currency || "USD").toLowerCase();
    const getRegionQuery = gql`
      query GetRegion($currencyCode: String!) {
        regions(where: { currency: { code: { equals: $currencyCode } } }) {
          id
          taxRate
          currency {
            id
            code
          }
        }
      }
    `;
    
    const { regions } = await openFrontClient.request(getRegionQuery, {
      currencyCode: currencyCode,
    }) as any;
    
    const region = regions[0];
    if (!region) {
      throw new Error(`No region found for currency: ${currencyCode}`);
    }

    // Step 2: create or recover the supplier cart by Openship's durable key.
    const findExistingCart = async () => {
      if (!idempotencyKey) return null;
      const result = await openFrontClient.request(gql`
        query FindSupplierCart($idempotencyKey: String!) {
          carts(
            where: { idempotencyKey: { equals: $idempotencyKey } }
            take: 1
          ) {
            id
            region { id currency { id code } }
            lineItems {
              id
              quantity
              metadata
              productVariant { id }
            }
            shippingAddress { id }
            billingAddress { id }
            order { id displayId total status }
          }
        }
      `, { idempotencyKey }) as any;
      return result.carts?.[0] || null;
    };

    let cart: any = await findExistingCart();
    if (cart?.order?.id) {
      return {
        purchaseId: cart.order.id,
        orderNumber: `#${cart.order.displayId}`,
        totalPrice: cart.order.total,
        url: `${platform.domain.replace(/\/$/, '')}/account/orders/details/${cart.order.id}`,
        lineItems: cartItems.map((item: any) => ({
          id: item.id,
          title: item.name || `Product ${item.variantId}`,
          quantity: item.quantity,
          variantId: item.variantId,
        })),
        status: cart.order.status || 'pending',
        reconciled: true,
      };
    }

    if (!cart) {
      try {
        const result = await openFrontClient.request(gql`
          mutation CreateCart($data: CartCreateInput!) {
            createCart(data: $data) {
              id
              region { id currency { id code } }
            }
          }
        `, {
          data: {
            region: { connect: { id: region.id } },
            email: shipping?.email || `order-${Date.now()}@openship.generated`,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          },
        }) as any;
        cart = { ...result.createCart, lineItems: [] };
      } catch (error) {
        // A concurrent retry may have created the same unique cart key.
        cart = await findExistingCart();
        if (!cart) throw error;
      }
    }

    // Step 3: Add line items to cart (this computes unitPrice/total automatically)
    const lineItemsToCreate = [];
    for (const item of cartItems) {
      lineItemsToCreate.push({
        productVariant: { connect: { id: item.variantId } },
        quantity: item.quantity,
        metadata: {
          openshipCartItemId: item.id,
          openshipSourceLineItemId: item.lineItemId || null,
        },
      });
    }

    if (cart.lineItems?.length) {
      const existingByCartItem = new Map(
        cart.lineItems.map((line: any) => [
          String(line.metadata?.openshipCartItemId || ''),
          line,
        ])
      );
      const exactRecovery =
        cart.lineItems.length === cartItems.length &&
        cartItems.every((item: any) => {
          const line: any = existingByCartItem.get(String(item.id));
          return line &&
            line.productVariant?.id === item.variantId &&
            Number(line.quantity) === Number(item.quantity);
        });
      if (!exactRecovery) {
        throw new Error('Existing supplier cart does not match the claimed Openship items');
      }
    } else {
      await openFrontClient.request(gql`
        mutation AddLineItemsToCart($cartId: ID!, $data: CartUpdateInput!) {
          updateActiveCart(cartId: $cartId, data: $data) { id }
        }
      `, {
        cartId: cart.id,
        data: { lineItems: { create: lineItemsToCreate } },
      });
    }

    // Steps 4-5: create and attach an address only when recovery has not
    // already reached this point.
    if (!cart.shippingAddress?.id || !cart.billingAddress?.id) {
      const { createAddress: shippingAddr } = await openFrontClient.request(gql`
        mutation CreateAddress($data: AddressCreateInput!) {
          createAddress(data: $data) { id }
        }
      `, {
        data: {
          firstName: shipping.firstName,
          lastName: shipping.lastName,
          address1: shipping.address1,
          address2: shipping.address2 || '',
          city: shipping.city,
          province: shipping.state || shipping.province,
          postalCode: shipping.zip,
          phone: shipping.phone || '',
          country: {
            connect: { iso2: String(shipping.country).toLowerCase() },
          },
        },
      }) as any;

      await openFrontClient.request(gql`
        mutation UpdateCartAddresses($cartId: ID!, $data: CartUpdateInput!) {
          updateActiveCart(cartId: $cartId, data: $data) { id }
        }
      `, {
        cartId: cart.id,
        data: {
          shippingAddress: { connect: { id: shippingAddr.id } },
          billingAddress: { connect: { id: shippingAddr.id } },
        },
      });
    }

    // Step 6: Complete cart to create order (like storefront placeOrder)
    const completeResult = await openFrontClient.request(gql`
      mutation CompleteActiveCart($cartId: ID!) {
        completeActiveCart(cartId: $cartId)
      }
    `, {
      cartId: cart.id
    }) as any;

    const order = completeResult.completeActiveCart;
    if (!order?.id) {
      throw new Error("Failed to complete cart - no order created");
    }

    // Process line items from cart items (since order doesn't include line items)
    const processedLineItems = cartItems.map((item: any) => ({
      id: item.id,
      cartItemId: item.id,
      title: item.name || `Product ${item.variantId}`,
      quantity: item.quantity,
      variantId: item.variantId,
    }));

    // Return in the same format as Shopify channel
    return {
      purchaseId: order.id,
      orderNumber: `#${order.displayId}`,
      totalPrice: order.total,
      url: `${platform.domain.replace(/\/$/, '')}/account/orders/details/${order.id}`,
      lineItems: processedLineItems,
      status: "pending",
    };

  } catch (error: any) {
    // Return error response with detailed error info
    return {
      purchaseId: null,
      orderNumber: null,
      totalPrice: "0.00",
      url: null,
      lineItems: cartItems.map((item: any) => ({
        id: `error_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        title: item.name || `Product ${item.variantId}`,
        quantity: item.quantity,
        variantId: item.variantId,
        productId: item.productId
      })),
      status: "error",
      error: error instanceof Error ? error.message : "Unknown error"
    };
  }
}

// Create a durable OpenFront subscription. Customer-token sessions are
// restricted by OpenFront to USER-scoped fulfillment endpoints; OAuth operator
// sessions create STORE-scoped endpoints.
export async function createWebhookFunction({
  platform,
  endpoint,
  events,
  registrationKey,
}: {
  platform: OpenFrontPlatform;
  endpoint: string;
  events: string[];
  registrationKey?: string;
}) {
  if (events.includes('ORDER_CANCELLED')) {
    throw new Error(
      'OpenFront does not support ORDER_CANCELLED webhooks. Only TRACKING_CREATED webhooks are currently supported.'
    );
  }

  const openFrontEvents = openFrontChannelEvents(events);

  const webhookSecret = platform.webhookSecret;
  if (!webhookSecret) {
    throw new Error('OpenFront channel webhook verification secret is not configured');
  }

  if (!registrationKey) throw new Error('OpenFront channel webhook registration key is required');
  const openFrontClient = await createOpenFrontClient(platform);
  const result = await openFrontClient.request(gql`
    mutation RegisterChannelWebhook(
      $registrationKey: String!
      $url: String!
      $events: [String!]!
      $secret: String!
    ) {
      registerWebhookEndpoint(
        registrationKey: $registrationKey
        url: $url
        events: $events
        secret: $secret
        requiredScope: "USER"
      ) {
        id
        url
        events
        isActive
        createdAt
      }
    }
  `, {
    registrationKey,
    url: endpoint,
    events: openFrontEvents,
    secret: webhookSecret,
  }) as any;
  const durableWebhook = result.registerWebhookEndpoint;

  if (!durableWebhook?.id) {
    throw new Error('OpenFront did not persist the tracking webhook endpoint');
  }

  return {
    webhooks: [{
      id: durableWebhook.id,
      callbackUrl: durableWebhook.url,
      topic: openFrontEvents.join(', '),
      format: 'JSON',
      createdAt: durableWebhook.createdAt || new Date().toISOString(),
    }],
    webhookId: durableWebhook.id,
  };
}

export async function deleteWebhookFunction({
  platform,
  webhookId,
}: {
  platform: OpenFrontPlatform;
  webhookId: string;
}) {
  const openFrontClient = await createOpenFrontClient(platform);
  if (webhookId.startsWith('user-')) {
    throw new Error('Legacy user webhook IDs must be replaced by a durable subscription');
  }

  await openFrontClient.request(gql`
    mutation DeleteChannelWebhook($where: WebhookEndpointWhereUniqueInput!) {
      deleteWebhookEndpoint(where: $where) { id }
    }
  `, { where: { id: webhookId } });

  return { success: true, deletedWebhookSubscriptionId: webhookId };
}

export async function getWebhooksFunction({
  platform,
}: {
  platform: OpenFrontPlatform;
}) {
  const openFrontClient = await createOpenFrontClient(platform);
  const { webhookEndpoints } = await openFrontClient.request(gql`
    query GetChannelWebhooks {
      webhookEndpoints(where: { isActive: { equals: true }, scope: { equals: "USER" } }) {
        id
        url
        events
        createdAt
      }
    }
  `) as any;

  const resourceId = String(platform.resourceId || '').trim();
  const expectedPath = resourceId
    ? `/api/handlers/channel/create-tracking/${resourceId}`
    : null;
  return {
    webhooks: (webhookEndpoints || [])
      .filter((webhook: any) => {
        if (!webhook.events?.includes('fulfillment.created')) return false;
        if (!expectedPath) return true;
        try {
          return new URL(webhook.url).pathname === expectedPath;
        } catch {
          return false;
        }
      })
      .map((webhook: any) => ({
        id: webhook.id,
        callbackUrl: webhook.url,
        topic: 'TRACKING_CREATED',
        format: 'JSON',
        createdAt: webhook.createdAt,
      })),
  };
}

// Function to handle purchase tracking updates
export async function addTrackingFunction({
  platform,
  purchaseId,
  trackingCompany,
  trackingNumber,
}: {
  platform: OpenFrontPlatform;
  purchaseId: string;
  trackingCompany: string;
  trackingNumber: string;
}) {
  const openFrontClient = await createOpenFrontClient(platform);

  // Update fulfillment order with tracking information
  const updateTrackingMutation = gql`
    mutation UpdateOrderTracking($where: OrderWhereUniqueInput!, $data: OrderUpdateInput!) {
      updateOrder(where: $where, data: $data) {
        id
        orderNumber
        status
      }
    }
  `;

  // Create or update fulfillment record
  const createFulfillmentMutation = gql`
    mutation CreateOrderFulfillment($data: FulfillmentCreateInput!) {
      createFulfillment(data: $data) {
        id
        trackingNumber
        trackingCompany
        status
      }
    }
  `;

  try {
    // Create fulfillment record
    const fulfillmentResult = await openFrontClient.request(createFulfillmentMutation, {
      data: {
        order: { connect: { id: purchaseId } },
        trackingNumber,
        trackingCompany,
        status: "shipped"
      },
    });

    // Update order status
    await openFrontClient.request(updateTrackingMutation, {
      where: { id: purchaseId },
      data: { status: "shipped" },
    });

    return fulfillmentResult;
  } catch (error) {
    throw error;
  }
}

// Webhook handler for fulfillment updates
export async function fulfillmentUpdateWebhookHandler({
  platform,
  event,
  headers,
}: {
  platform: OpenFrontPlatform;
  event: any;
  headers: Record<string, string>;
}) {
  // Verify webhook authenticity
  const signature = headers["x-openfront-webhook-signature"];
  if (!signature) {
    throw new Error("Missing webhook signature");
  }

  const fulfillmentData = event.data;
  
  return {
    purchaseId: fulfillmentData.order?.id,
    trackingNumber: fulfillmentData.trackingNumber,
    trackingCompany: fulfillmentData.trackingCompany,
    status: fulfillmentData.status,
    type: "fulfillment_update"
  };
}

export async function oAuthFunction({
  platform,
  callbackUrl,
  state,
}: {
  platform: OpenFrontPlatform;
  callbackUrl: string;
  state: string;
}) {
  if (!platform.appKey) {
    throw new Error("OpenFront OAuth requires appKey in platform configuration");
  }

  const authUrl = buildOpenFrontOAuthUrl({
    domain: platform.domain,
    appKey: platform.appKey,
    callbackUrl,
    state,
    scopes: "read_products,write_products,read_orders,write_orders,read_fulfillments,write_fulfillments,read_webhooks,write_webhooks",
  });

  return { authUrl };
}

export async function oAuthCallbackFunction({
  platform,
  code,
  shop,
  state,
  appKey,
  appSecret,
  redirectUri,
}: {
  platform: OpenFrontPlatform;
  code: string;
  shop: string;
  state: string;
  appKey?: string;
  appSecret?: string;
  redirectUri?: string;
}) {
  // Use platform domain or shop parameter
  const domain = platform.domain || shop;
  const tokenUrl = `${domain}/api/oauth/token`;
  
  // Use passed credentials first (for flexibility), then platform's credentials
  const clientId = appKey || platform.appKey;
  const clientSecret = appSecret || platform.appSecret;
  
  if (!clientId || !clientSecret) {
    throw new Error("OpenFront OAuth requires appKey and appSecret in platform configuration or as parameters");
  }
  
  const formData = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri || "",
  });

  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: formData,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to exchange OAuth code for access token: ${response.statusText} - ${errorText}`);
  }

  const { access_token, refresh_token, expires_in } = await response.json();
  
  // Return OAuth response with refresh token support
  return {
    accessToken: access_token,
    refreshToken: refresh_token,
    expiresIn: expires_in,
    tokenExpiresAt: new Date(Date.now() + (expires_in * 1000)).toISOString()
  };
}

// Function to handle tracking/fulfillment webhook from OpenFront
export async function createTrackingWebhookHandler({
  platform,
  event,
  headers,
}: {
  platform: OpenFrontPlatform;
  event: any;
  headers: Record<string, string>;
}) {
  const signature = headers['x-webhook-signature'] || headers['x-openfront-webhook-signature'];
  if (!signature) throw new Error('Missing webhook signature');
  if (!platform.webhookSecret) throw new Error('OpenFront webhook verification secret is not configured');

  const suppliedDigest = signature.replace(/^sha256=/, '');
  const expectedDigest = crypto
    .createHmac('sha256', platform.webhookSecret)
    .update(JSON.stringify(event))
    .digest('hex');
  const suppliedBuffer = Buffer.from(suppliedDigest, 'hex');
  const expectedBuffer = Buffer.from(expectedDigest, 'hex');
  if (
    suppliedBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(suppliedBuffer, expectedBuffer)
  ) {
    throw new Error('Invalid webhook signature');
  }

  // Hardened OpenFront outbox payload.
  if (event.event === 'fulfillment.created') {
    const data = event.data || {};
    const purchaseId = data.orderId || data.order?.id;
    if (!purchaseId) throw new Error('Missing orderId in fulfillment webhook');
    if (!data.trackingNumber || !data.trackingCompany) {
      throw new Error('Missing tracking number or carrier in fulfillment webhook');
    }
    return {
      fulfillment: {
        id: data.id || `fulfillment_${purchaseId}`,
        orderId: purchaseId,
        purchaseId,
        status: 'shipped',
        trackingCompany: data.trackingCompany,
        trackingNumber: data.trackingNumber,
        trackingUrl: data.trackingUrl || null,
        lineItems: data.lineItems || [],
        createdAt: event.timestamp || new Date().toISOString(),
        updatedAt: event.timestamp || new Date().toISOString(),
      },
      type: 'fulfillment_created',
    };
  }

  // Legacy OpenFront payload retained for existing installations.
  if (event.event !== 'order.fulfilled') {
    throw new Error(`Unsupported event type: ${event.event}`);
  }

  const order = event.order;
  const fulfillment = event.fulfillment;

  if (!order?.id) {
    throw new Error('Missing order.id in webhook payload');
  }

  if (!fulfillment?.shippingLabels || fulfillment.shippingLabels.length === 0) {
    throw new Error('Missing shipping labels in fulfillment data');
  }

  // Get the first shipping label for tracking info
  const shippingLabel = fulfillment.shippingLabels[0];

  if (!shippingLabel.trackingNumber || !shippingLabel.carrier) {
    throw new Error('Missing tracking number or carrier in shipping label');
  }

  // Return tracking data in the expected format (matching Shopify pattern)
  return {
    fulfillment: {
      id: fulfillment.id || `fulfillment_${order.id}`,
      orderId: order.id,
      status: 'shipped',
      trackingCompany: shippingLabel.carrier,
      trackingNumber: shippingLabel.trackingNumber,
      trackingUrl: shippingLabel.url || null,
      purchaseId: order.id, // This is what the route expects to find cart items
      lineItems: fulfillment.items?.map((item: any) => ({
        id: item.id,
        title: item.lineItem?.title || 'Unknown Product',
        quantity: item.quantity,
        variantId: item.lineItem?.variantId || null,
        productId: item.lineItem?.productId || null,
      })) || [],
      createdAt: event.timestamp || new Date().toISOString(),
      updatedAt: event.timestamp || new Date().toISOString(),
    },
    type: "fulfillment_created"
  };
}

// Required OAuth scopes for OpenFront channel integration
const REQUIRED_SCOPES = "read_products,write_products,read_orders,write_orders,read_fulfillments,write_fulfillments,read_webhooks,write_webhooks";

export function scopes() {
  return REQUIRED_SCOPES;
}