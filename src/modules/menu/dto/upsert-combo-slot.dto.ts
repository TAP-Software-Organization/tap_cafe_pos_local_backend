import { ComboSlotDto } from './combo-slot.dto';

/// Same shape as ComboSlotDto — a slot's own id comes from the route param
/// (present = update, absent = create), not the body.
export class UpsertComboSlotDto extends ComboSlotDto {}
