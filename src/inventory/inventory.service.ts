import {
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { Role } from '../common/constants/role.enum';
import { PrismaService } from '../prisma/prisma.service';
import { LogDisposalDto } from './dto/log-disposal.dto';

@Injectable()
export class InventoryService {
  private readonly logger = new Logger(InventoryService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Adjusts the consumable stock manually if physical shelf inventory differs.
   */
  async adjustStockManually(
    user: { sub: string; role: string },
    stockId: string,
    newQuantity: number,
    reason: string,
  ) {
    this.logger.log(`Manual adjustment for stock ${stockId}: ${newQuantity}. Reason: ${reason}`);
    const scope = await this.resolveScope(user);
    // Ownership is part of the write itself: another hospital's stock id is
    // indistinguishable from a missing one.
    const res = await this.prisma.hospitalConsumableStock.updateMany({
      where: {
        id: stockId,
        ...(scope.hospitalId ? { hospitalId: scope.hospitalId } : {}),
      },
      data: { quantity: newQuantity },
    });
    if (res.count !== 1) {
      throw new NotFoundException(`Stock item with ID ${stockId} not found`);
    }
    return this.prisma.hospitalConsumableStock.findUnique({ where: { id: stockId } });
  }

  /**
   * Resolves which tenant the caller may touch. SUPER_ADMIN is unscoped;
   * HOSPITAL_ADMIN is bound to their hospital; PHARMACIST / BRANCH_MANAGER to
   * their branch. Anything else is refused.
   */
  private async resolveScope(user: { sub: string; role: string }): Promise<{
    unscoped?: true;
    hospitalId?: string;
    branchId?: string;
  }> {
    switch (user.role) {
      case Role.SUPER_ADMIN:
        return { unscoped: true };
      case Role.HOSPITAL_ADMIN: {
        const hospital = await this.prisma.hospital.findUnique({
          where: { userId: user.sub },
          select: { id: true },
        });
        if (!hospital) throw new ForbiddenException('No hospital for this account');
        return { hospitalId: hospital.id };
      }
      case Role.BRANCH_MANAGER: {
        const branch = await this.prisma.branch.findUnique({
          where: { managerId: user.sub },
          select: { id: true },
        });
        if (!branch) throw new ForbiddenException('No branch for this account');
        return { branchId: branch.id };
      }
      case Role.PHARMACIST: {
        const staff = await this.prisma.staff.findUnique({
          where: { userId: user.sub },
          select: { branchId: true },
        });
        if (!staff) throw new ForbiddenException('No branch for this account');
        return { branchId: staff.branchId };
      }
      default:
        throw new ForbiddenException('Not authorized for inventory operations');
    }
  }

  /**
   * Intercepts diagnostic completion and deducts consumables from inventory
   */
  async deductConsumablesForDiagnostic(diagnosticOrderId: string) {
    const order = await this.prisma.diagnosticOrder.findUnique({
      where: { id: diagnosticOrderId },
    });

    if (!order) {
      throw new NotFoundException(`Diagnostic Order ${diagnosticOrderId} not found`);
    }

    if (order.inventoryDeducted) {
      this.logger.warn(`Inventory already deducted for diagnostic order ${diagnosticOrderId}`);
      return;
    }

    // Determine hospital from the doctor attached to the order
    const doctor = await this.prisma.doctor.findUnique({
      where: { id: order.doctorId },
      include: { hospital: true },
    });

    if (!doctor || !doctor.hospital) {
      this.logger.warn(`Could not determine hospital for diagnostic order ${diagnosticOrderId}`);
      return;
    }

    const hospitalId = doctor.hospital.id;

    // Fetch the BOM mapping for this diagnostic type
    const boms = await this.prisma.diagnosticConsumableBOM.findMany({
      where: { diagnosticType: order.testType },
      include: { consumable: true },
    });

    if (boms.length === 0) {
      this.logger.log(`No consumable BOM found for test type ${order.testType}. Skipping deduction.`);
      return;
    }

    // Execute in a transaction
    await this.prisma.$transaction(async (prisma) => {
      for (const bom of boms) {
        // Find the specific consumable for this hospital
        const stock = await prisma.hospitalConsumableStock.findUnique({
          where: {
            hospitalId_itemName: {
              hospitalId,
              itemName: bom.consumable.itemName,
            },
          },
        });

        if (!stock) {
          this.logger.warn(`Consumable stock for ${bom.consumable.itemName} not found in hospital ${hospitalId}. Cannot deduct.`);
          continue; // Instead of throwing, we might just warn. Or we could throw if strict inventory is needed.
        }

        const newQuantity = stock.quantity - bom.quantityUsed;

        if (newQuantity < 0) {
          throw new BadRequestException(`Negative stock alert: Insufficient stock for ${stock.itemName}. Current: ${stock.quantity}, Required: ${bom.quantityUsed}`);
        }

        if (newQuantity <= stock.criticalThreshold) {
          this.logger.warn(`CRITICAL THRESHOLD ALERT: Stock for ${stock.itemName} dropped to ${newQuantity}`);
        }

        await prisma.hospitalConsumableStock.update({
          where: { id: stock.id },
          data: { quantity: newQuantity },
        });
      }

      // Mark the diagnostic order as deducted
      await prisma.diagnosticOrder.update({
        where: { id: order.id },
        data: { inventoryDeducted: true },
      });
    });

    this.logger.log(`Successfully deducted inventory for diagnostic order ${diagnosticOrderId}`);
  }

  /**
   * Intercepts surgery completion and deducts consumables from inventory
   */
  async deductConsumablesForSurgery(bookingId: string) {
    const booking = await this.prisma.surgeryBooking.findUnique({
      where: { id: bookingId },
    });

    if (!booking) {
      throw new NotFoundException(`Surgery Booking ${bookingId} not found`);
    }

    if (booking.inventoryDeducted) {
      this.logger.warn(`Inventory already deducted for surgery booking ${bookingId}`);
      return;
    }

    const hospitalId = booking.hospitalId;

    // Fetch the BOM mapping for this specific surgical procedure
    const boms = await this.prisma.surgeryConsumableBOM.findMany({
      where: { procedureName: booking.procedureName },
      include: { consumable: true },
    });

    if (boms.length === 0) {
      this.logger.log(`No consumable BOM found for procedure '${booking.procedureName}'. Skipping deduction.`);
      return;
    }

    // Execute safely in a transaction
    await this.prisma.$transaction(async (prisma) => {
      for (const bom of boms) {
        // Look up the specific stock record for this hospital
        const stock = await prisma.hospitalConsumableStock.findUnique({
          where: {
            id: bom.consumableId,
          },
        });

        if (!stock) {
          this.logger.warn(`Consumable stock ID ${bom.consumableId} not found. Cannot deduct.`);
          continue; 
        }

        const newQuantity = stock.quantity - bom.quantityUsed;

        if (newQuantity < 0) {
          throw new BadRequestException(
            `Negative stock alert: Insufficient stock for ${stock.itemName}. Current: ${stock.quantity}, Required: ${bom.quantityUsed}`
          );
        }

        if (newQuantity <= stock.criticalThreshold) {
          this.logger.warn(`CRITICAL THRESHOLD ALERT: Stock for ${stock.itemName} dropped to ${newQuantity}`);
        }

        // Deduct the quantity
        await prisma.hospitalConsumableStock.update({
          where: { id: stock.id },
          data: { quantity: newQuantity },
        });
      }

      // Mark the surgery booking as deducted to prevent double-billing
      await prisma.surgeryBooking.update({
        where: { id: booking.id },
        data: { inventoryDeducted: true },
      });
    });

    this.logger.log(`Successfully deducted inventory for surgery booking ${bookingId}`);
  }

  /**
   * Deduct stock due to expiry and log the disposal.
   *
   * Tenant-scoped (the caller can only dispose their own hospital's / branch's
   * stock) and atomic (a conditional decrement, so concurrent disposals cannot
   * drive stock negative or double-dispose).
   */
  async logDisposal(
    dto: LogDisposalDto,
    user: { sub: string; role: string },
  ) {
    const scope = await this.resolveScope(user);
    const isHospitalItem =
      dto.itemType === 'Hospital Consumable' || dto.itemType === 'Hospital Drug';
    if (!scope.unscoped) {
      if (isHospitalItem && !scope.hospitalId) {
        throw new ForbiddenException('Not authorized to dispose hospital stock');
      }
      if (!isHospitalItem && !scope.branchId) {
        throw new ForbiddenException('Not authorized to dispose pharmacy stock');
      }
    }

    return this.prisma.$transaction(async (prisma) => {
      let itemName: string;
      const notFound = (what: string) => new NotFoundException(`${what} not found`);
      const insufficient = () =>
        new BadRequestException('Insufficient quantity to dispose');

      if (dto.itemType === 'Hospital Consumable') {
        const where: any = { id: dto.itemId, ...(scope.hospitalId ? { hospitalId: scope.hospitalId } : {}) };
        const stock = await prisma.hospitalConsumableStock.findFirst({ where });
        if (!stock) throw notFound('Consumable');
        const res = await prisma.hospitalConsumableStock.updateMany({
          where: { ...where, quantity: { gte: dto.quantity } },
          data: { quantity: { decrement: dto.quantity } },
        });
        if (res.count !== 1) throw insufficient();
        itemName = stock.itemName;
      } else if (dto.itemType === 'Hospital Drug') {
        const hospitalId = scope.hospitalId ?? dto.hospitalId;
        if (!hospitalId) {
          throw new BadRequestException('hospitalId is required for this operation');
        }
        const stock = await prisma.hospitalDrugStock.findFirst({
          where: { drugId: dto.itemId, hospitalId },
          include: { drug: true },
        });
        if (!stock) throw notFound('Hospital Drug Stock');
        const res = await prisma.hospitalDrugStock.updateMany({
          where: { drugId: dto.itemId, hospitalId, quantity: { gte: dto.quantity } },
          data: { quantity: { decrement: dto.quantity } },
        });
        if (res.count !== 1) throw insufficient();
        itemName = stock.drug?.genericName ?? dto.itemId;
      } else {
        const where: any = { id: dto.itemId, ...(scope.branchId ? { branchId: scope.branchId } : {}) };
        const stock = await prisma.medication.findFirst({ where });
        if (!stock) throw notFound('Medication');
        const res = await prisma.medication.updateMany({
          where: { ...where, quantity: { gte: dto.quantity } },
          data: { quantity: { decrement: dto.quantity } },
        });
        if (res.count !== 1) throw insufficient();
        itemName = stock.name;
      }

      return prisma.disposalLog.create({
        data: {
          itemId: dto.itemId,
          itemName, // from the database row, never the client
          itemType: dto.itemType,
          quantity: dto.quantity,
          method: dto.method,
          notes: dto.notes,
          authorizedBy: user.sub,
        },
      });
    }, { timeout: 15000 });
  }
}
