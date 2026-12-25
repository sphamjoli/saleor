#!/usr/bin/env python3
"""Bootstrap an isolated Saleor database with synthetic data for MandateOps audit."""

import datetime
import os
import sys
from decimal import Decimal

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "saleor.settings")

import django  # noqa: E402
from django.core.management import call_command  # noqa: E402
from django.utils import timezone  # noqa: E402

django.setup()

# 1. Apply migrations
call_command("migrate", "--noinput", verbosity=1)

from saleor.account.models import Address, Group, User  # noqa: E402
from saleor.channel.models import Channel  # noqa: E402
from saleor.permission.models import Permission  # noqa: E402
from saleor.payment.gateways.stripe.consts import PLUGIN_ID, PLUGIN_NAME  # noqa: E402
from saleor.plugins.models import PluginConfiguration  # noqa: E402
from saleor.product.models import (  # noqa: E402
    Category,
    Product,
    ProductChannelListing,
    ProductType,
    ProductVariant,
    ProductVariantChannelListing,
)
from saleor.warehouse.models import Stock, Warehouse  # noqa: E402

# 2. Ensure default channel (USD, auto-confirm)
channel, _ = Channel.objects.update_or_create(
    slug="default-channel",
    defaults={
        "name": "Audit Channel",
        "is_active": True,
        "currency_code": "USD",
        "default_country": "US",
        "automatically_confirm_all_new_orders": True,
    },
)

# 3. Ensure synthetic warehouse linked to channel
address, _ = Address.objects.get_or_create(
    street_address_1="100 Audit Way",
    city="New York",
    postal_code="10001",
    country="US",
    country_area="NY",
    defaults={"first_name": "Audit", "last_name": "Warehouse"},
)
warehouse, _ = Warehouse.objects.update_or_create(
    slug="audit-warehouse",
    defaults={"name": "Audit Warehouse", "address": address},
)
warehouse.channels.add(channel)

# 4. Ensure non-shippable product & variant priced at $25.00 USD (2500 minor units)
product_type, _ = ProductType.objects.update_or_create(
    slug="audit-digital",
    defaults={
        "name": "Audit Digital",
        "is_shipping_required": False,
        "has_variants": True,
    },
)
category, _ = Category.objects.update_or_create(
    slug="audit-category",
    defaults={"name": "Audit Category"},
)
product, _ = Product.objects.update_or_create(
    slug="audit-item",
    defaults={
        "name": "Audit Item",
        "product_type": product_type,
        "category": category,
    },
)
past = timezone.now() - datetime.timedelta(days=1)
ProductChannelListing.objects.update_or_create(
    product=product,
    channel=channel,
    defaults={
        "is_published": True,
        "published_at": past,
        "visible_in_listings": True,
        "available_for_purchase_at": past,
        "currency": "USD",
    },
)
variant, _ = ProductVariant.objects.update_or_create(
    sku="AUDIT-SKU-2500",
    defaults={
        "name": "Audit Variant",
        "product": product,
        "track_inventory": False,
    },
)
ProductVariantChannelListing.objects.update_or_create(
    variant=variant,
    channel=channel,
    defaults={
        "price_amount": Decimal("25.00"),
        "currency": "USD",
    },
)
Stock.objects.update_or_create(
    warehouse=warehouse,
    product_variant=variant,
    defaults={"quantity": 1000},
)

# 5. Ensure staff superuser for GraphQL admin operations (e.g. paymentRefund)
admin_email = "audit-admin@example.com"
admin_password = "synthetic-audit-password-only"
admin, created = User.objects.get_or_create(
    email=admin_email,
    defaults={
        "is_active": True,
        "is_staff": True,
        "is_superuser": True,
        "is_confirmed": True,
    },
)
admin.is_active = True
admin.is_staff = True
admin.is_superuser = True
admin.is_confirmed = True
admin.set_password(admin_password)
admin.save()

admin_group, _ = Group.objects.update_or_create(
    name="Audit Full Access",
    defaults={"restricted_access_to_channels": False},
)
manage_orders = Permission.objects.filter(codename="manage_orders").first()
if manage_orders:
    admin_group.permissions.add(manage_orders)
admin.groups.add(admin_group)

# 6. Configure Stripe gateway plugin with synthetic/lab credentials from environment
stripe_secret = os.environ.get("STRIPE_SECRET_KEY", "sk_test_synthetic_audit_only")
stripe_webhook_secret = os.environ.get(
    "STRIPE_WEBHOOK_SECRET", "whsec_synthetic_audit_only"
)
PluginConfiguration.objects.update_or_create(
    identifier=PLUGIN_ID,
    channel=channel,
    defaults={
        "name": PLUGIN_NAME,
        "active": True,
        "configuration": [
            {"name": "public_api_key", "value": "pk_test_synthetic_audit_only"},
            {"name": "secret_api_key", "value": stripe_secret},
            {"name": "automatic_payment_capture", "value": True},
            {"name": "supported_currencies", "value": "USD"},
            {"name": "include_receipt_email", "value": False},
            {"name": "webhook_endpoint_id", "value": "we_synthetic_audit"},
            {"name": "webhook_secret_key", "value": stripe_webhook_secret},
        ],
    },
)

print(
    f"Saleor audit bootstrap complete: channel={channel.slug}, "
    f"variant_pk={variant.pk}, stripe_active=True",
    file=sys.stderr,
)
