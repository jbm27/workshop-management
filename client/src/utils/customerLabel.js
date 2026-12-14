/** Label for customer pickers: company first when present, then contact name. */
export function formatCustomerLabel(customer) {
  if (!customer) return '';
  const company = String(customer.company_name || '').trim();
  const name = String(customer.name || '').trim();
  if (company && name && company.toLowerCase() !== name.toLowerCase()) {
    return `${company} · ${name}`;
  }
  return company || name || (customer.id != null ? `Customer #${customer.id}` : '');
}

export function formatVehicleLabel(vehicle) {
  if (!vehicle) return '';
  const plate = [vehicle.registration, vehicle.make, vehicle.model].filter(Boolean).join(' ');
  return plate || (vehicle.id != null ? `Vehicle #${vehicle.id}` : '');
}
