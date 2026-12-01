// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

contract MockGovernanceHarness {
    address public owner;
    address public token;

    constructor(address _owner) {
        owner = _owner;
    }

    function setToken(address _token) external {
        token = _token;
    }

    function transferOwnership(address newOwner) external {
        owner = newOwner;
    }
}