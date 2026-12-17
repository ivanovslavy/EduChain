// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ClassroomRegistry} from "../ClassroomRegistry.sol";

/// @dev TEST ONLY. Replaces the random draw with a scripted one so collisions can be forced.
///      mode 0 = always the same raw value (every draw collides once the first number is taken)
///      mode 1 = attempt 0 returns `fixedRaw`, later attempts return `fixedRaw + attempt`
contract ClassroomRegistryHarness is ClassroomRegistry {
    uint256 public fixedRaw;
    uint8 public mode;

    constructor(address whitelist_, address owner_) ClassroomRegistry(whitelist_, owner_) {}

    function setDraw(uint256 raw, uint8 mode_) external {
        fixedRaw = raw;
        mode = mode_;
    }

    function _entropy(uint256, uint256 attempt) internal view override returns (uint256) {
        return mode == 0 ? fixedRaw : fixedRaw + attempt;
    }
}
