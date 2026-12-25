const EVM_HEX_ADDRESS_REGEX = /^0x[0-9a-fA-F]{40}$/;

/**
 * True only for the `0x` + 40 hex form. ethers' `getAddress` also accepts prefix-less and ICAP
 * addresses, so without this check one wallet could be verified, and then stored, under several strings.
 */
export const isEvmHexAddress = (address: string): boolean => EVM_HEX_ADDRESS_REGEX.test(address);
